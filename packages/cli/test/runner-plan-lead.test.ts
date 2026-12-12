/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead round of a plan: the prompt, the three results the lead may leave,
// and the refusal of an edit that is not a plan.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError } from "@hitmeup/client";
import { Stop } from "../src/host-stop.ts";
import type { Runner } from "../src/runner.ts";
import { build, handoffDenied } from "../src/runner-build.ts";
import { RunnerConfig } from "../src/runner-config.ts";
import { Job } from "../src/runner-job.ts";
import { planLeadPass } from "../src/runner-plan-claim.ts";
import { parsePlanLead, planLeadPrompt, RESULT_BYTES } from "../src/runner-plan-lead.ts";
import * as kept from "../src/runner-state.ts";
import { ValidationFailure } from "../src/runner-validation.ts";
import { agent } from "./runner-support.ts";

const RUN = "01HZZZZZZZZZZZZZZZZZZZZZZY";
const dir = mkdtempSync(join(tmpdir(), "hmu-plan-lead-"));

const handoff = {
  run: { id: RUN, fence: 6, purpose: "plan_lead", round: 4, input: "lead", spec_rev: 3 },
  request: {
    name: "web#9",
    code: "web#9",
    title: "Add a team page",
    text: "Add a page that lists the team members of Acme.",
    spec: "A team page at /team that lists each member.",
  },
  shape: {
    round: 3,
    questions: null,
    answers: null,
    plan: [
      {
        title: "Write the team page",
        text: "Add the page",
        criteria: ["The page /team lists the members by name."],
        profile: "web",
        blocked_by: [],
      },
    ],
  },
  remarks: [
    { round: 1, by: "reviewer-a", remarks: "The plan forgets the photos.", at: 1 },
    { round: 2, by: "reviewer-b", remarks: "The photos still have no Ticket.", at: 2 },
    { round: 3, by: "reviewer-a", remarks: "Sort order is not stated.", at: 3 },
  ],
  feedback: "Sort order is not stated.",
  decisions: [],
  rules: { text: "Never touch the billing module.", entries: [] },
};

const TICKETS = [
  {
    title: "Write the team page",
    text: "",
    criteria: ["The page /team lists the members by name."],
    profile: "web",
    blocked_by: [],
    waits_for: [],
  },
  {
    title: "Add the photos",
    text: "",
    criteria: ["Each member on /team has a photo."],
    profile: "web",
    blocked_by: [1],
    waits_for: [],
  },
];

const QUESTION = {
  text: "Which order?",
  options: ["By name", "By team"],
  recommended: 1,
  why: "The Request does not say.",
};

describe("the prompt of a plan lead round", () => {
  const p = planLeadPrompt(handoff, "/r/plan-lead.json");

  test("it holds the Request", () => {
    expect(p).toContain("Add a page that lists the team members of Acme.");
    expect(p).toContain("Add a team page");
    expect(p).toContain("A team page at /team that lists each member.");
  });

  test("it holds the plan", () => {
    expect(p).toContain("Write the team page");
    expect(p).toContain("The page /team lists the members by name.");
  });

  test("it holds every earlier remark, with its round", () => {
    for (const m of handoff.remarks) expect(p).toContain(m.remarks);
    expect(p).toContain("Review round 1 (reviewer-a)");
    expect(p).toContain("Review round 2 (reviewer-b)");
  });

  test("it names the three forms, the result file and when a person may be called", () => {
    expect(p).toContain("/r/plan-lead.json");
    for (const k of ['"kind":"approve"', '"kind":"edit"', '"kind":"person"'])
      expect(p).toContain(k);
    expect(p).toContain("only when the choice is truly not obvious");
    expect(p).toContain("recommended option");
    expect(p).toContain("Never touch the billing module.");
  });
});

describe("the lead result parser", () => {
  test("it accepts the approve form", () => {
    expect(parsePlanLead('{"kind":"approve","why":"The plan covers it."}')).toEqual({
      kind: "approve",
      why: "The plan covers it.",
    });
  });

  test("it accepts the edit form", () => {
    const edit = {
      kind: "edit" as const,
      why: "Photos added.",
      spec: "A team page with photos.",
      tickets: TICKETS,
    };
    expect(parsePlanLead(JSON.stringify(edit))).toEqual(edit);
  });

  test("it accepts the person form", () => {
    const person = { kind: "person" as const, question: QUESTION };
    expect(parsePlanLead(JSON.stringify(person))).toEqual(person);
  });

  test("it refuses an edit with a malformed spec", () => {
    for (const spec of ["", "   ", 7, null]) {
      const raw = JSON.stringify({ kind: "edit", why: "x", spec, tickets: TICKETS });
      expect(() => parsePlanLead(raw)).toThrow(ValidationFailure);
    }
  });

  test("it refuses an edit with a malformed ticket list", () => {
    const one = TICKETS[0] as Record<string, unknown>;
    for (const tickets of [
      [],
      "Write the page",
      [{ ...one, criteria: undefined }],
      [{ ...one, extra: true }],
      [{ ...one, blocked_by: [1] }],
    ]) {
      const raw = JSON.stringify({ kind: "edit", why: "x", spec: "A page.", tickets });
      expect(() => parsePlanLead(raw)).toThrow(ValidationFailure);
    }
  });

  test("it refuses what is not JSON or not one of the forms", () => {
    for (const bad of ["{", "[]", '{"kind":"return","remarks":"x"}', '{"kind":"approve"}']) {
      expect(() => parsePlanLead(bad)).toThrow(ValidationFailure);
    }
  });
});

const job = (script: string) =>
  new Job({
    cfg: RunnerConfig.parse({ agent_id: "A1", prompt: "stdin" }),
    state: dir,
    addr: "shop/lead",
    handoff,
    argv: [agent(dir, `fake-${Math.random().toString(36).slice(2)}`, script)],
    managed: false,
    cancel: new Promise<string>(() => {}),
  });

const says = (json: string) => `cat > /dev/null\nprintf '%s' '${json}' > "$HMU_PLAN_LEAD_RESULT"`;

describe("a plan lead Run", () => {
  test("its result is sent as the lead's end", async () => {
    const [end] = await build(job(says('{"kind":"approve","why":"Covered."}')));
    expect(end).toMatchObject({ lead: { kind: "approve", why: "Covered." } });
    expect(end.failed).toBeUndefined();
  });

  test("an edit as large as a planner's plan is read and sent", async () => {
    // One Ticket with 17 criteria of 16000 characters: within a planner's
    // limits, and above 256 KiB.
    const big = {
      kind: "edit",
      why: "The criteria are spelled out.",
      spec: "A team page.",
      tickets: [{ ...TICKETS[0], criteria: Array.from({ length: 17 }, () => "a".repeat(16_000)) }],
    };
    const json = JSON.stringify(big);
    expect(json.length).toBeGreaterThan(256 * 1024);
    expect(json.length).toBeLessThan(RESULT_BYTES);
    const file = join(dir, "big-plan-lead.json");
    writeFileSync(file, json);
    const [end] = await build(job(`cat > /dev/null\ncp '${file}' "$HMU_PLAN_LEAD_RESULT"`));
    expect(end.failed).toBeUndefined();
    expect(end.lead).toEqual(big);
  });

  test("an unreadable result fails the round", async () => {
    const [end] = await build(job(says("not json")));
    expect(end.lead).toBeUndefined();
    expect(String(end.failed)).toContain("Invalid lead JSON");
  });

  test("its hand-off is taken without a repository and goes to the plan lead routes", () => {
    expect(handoffDenied(RunnerConfig.parse({ agent_id: "A1" }), handoff)).toBeUndefined();
    const k = { handoff, end_key: "k", end: null, push_refusals: 0, last_push_refusal: null };
    expect(kept.runKind(k)).toBe("plan-leads");
    expect(kept.keptName(k)).toBe("web#9");
    expect(kept.isRequestRun(k)).toBe(true);
  });
});

/** A Coordinator's Runner with a fake client that records every call. */
function coordinator(answer: (path: string) => unknown) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const state = mkdtempSync(join(tmpdir(), "hmu-plan-lead-state-"));
  const r = {
    env: { hostname: "box-one" },
    own: {
      client: {
        call: async (_m: string, path: string, o: { body: Record<string, unknown> }) => {
          calls.push({ path, body: o.body });
          return answer(path);
        },
      },
    },
    project: "/v1/projects/P1",
    state,
    cfg: RunnerConfig.parse({ agent_id: "A1" }),
    // Not stopped, not drained: the claim goes.
    stop: new Stop(false),
    say: () => {},
    take: async () => "ran" as const,
  } as unknown as Runner;
  return { r, calls, state };
}

const notFound = {
  code: "not_found",
  message: "No such route.",
  hint: null,
  retryable: false,
  refetch: false,
  retry_after_s: null,
  docs: null,
  status: 404,
};

describe("the claim of a plan lead round", () => {
  test("a Coordinator claims over the plan lead route; nothing waiting spends the key", async () => {
    const { r, calls, state } = coordinator(() => ({ run: null }));
    expect(await planLeadPass(r, false, false)).toBeUndefined();
    expect(calls[0]?.path).toBe("/v1/projects/P1/plan-leads/claim");
    expect(typeof calls[0]?.body.key).toBe("string");
    expect(existsSync(join(state, kept.PLAN_LEAD_ASKING))).toBe(false);
  });

  test("a round that is given is taken", async () => {
    const { r } = coordinator(() => handoff);
    expect(await planLeadPass(r, false, false)).toBe("ran");
  });

  test("a server without the route gives nothing, and the Runner goes on", async () => {
    const { r } = coordinator(() => {
      throw ClientError.fromServer(notFound);
    });
    expect(await planLeadPass(r, false, false)).toBeUndefined();
  });
});
