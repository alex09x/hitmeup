/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The plan review Run: the prompt, the three results a fake reviewer agent can
// leave, an unreadable answer as a refusal, and the claim refused by the server.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError } from "@hitmeup/client";
import { build, handoffDenied } from "../src/runner-build.ts";
import { RunnerConfig } from "../src/runner-config.ts";
import { Job } from "../src/runner-job.ts";
import { notForMe } from "../src/runner-plan-claim.ts";
import { parsePlanReview, planReviewPrompt } from "../src/runner-plan-review.ts";
import * as kept from "../src/runner-state.ts";
import { agent } from "./runner-support.ts";

const wire = (code: string, message: string) => ({
  code,
  message,
  hint: null,
  retryable: false,
  refetch: false,
  retry_after_s: null,
  docs: null,
  status: 409,
});

const RUN = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const dir = mkdtempSync(join(tmpdir(), "hmu-plan-review-"));

const handoff = {
  run: { id: RUN, fence: 4, purpose: "plan_review", round: 1, spec_rev: 2 },
  request: {
    name: "web#7",
    code: "web#7",
    title: "Add a team page",
    text: "Add a page that lists the team members of Acme.",
    spec: "A team page at /team that lists each member.",
  },
  shape: {
    round: 1,
    questions: null,
    answers: [{ question: "Which order?", answer: "By name" }],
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
  decisions: [{ op: "plan_decided", by: "Dana", note: "Use the plain layout.", at: 1 }],
  rules: { text: "Never touch the billing module.", entries: [] },
};

const job = (script: string, h: Record<string, unknown> = handoff) =>
  new Job({
    cfg: RunnerConfig.parse({ agent_id: "A1", prompt: "stdin" }),
    state: dir,
    addr: "shop/reviewer",
    handoff: h,
    argv: [agent(dir, `fake-${Math.random().toString(36).slice(2)}`, script)],
    managed: false,
    cancel: new Promise<string>(() => {}),
  });

/** A fake agent that leaves `json` as its result. */
const says = (json: string) => `cat > /dev/null\nprintf '%s' '${json}' > "$HMU_PLAN_REVIEW_RESULT"`;

describe("the prompt of a plan review", () => {
  const p = planReviewPrompt(handoff, "/r/plan-review.json");

  test("it holds the Request text, the answers, the spec and the plan", () => {
    expect(p).toContain("Add a page that lists the team members of Acme.");
    expect(p).toContain("By name");
    expect(p).toContain("A team page at /team that lists each member.");
    expect(p).toContain("The page /team lists the members by name.");
  });

  test("it holds the project's rules and the earlier decisions", () => {
    expect(p).toContain("Never touch the billing module.");
    expect(p).toContain("Use the plain layout.");
  });

  test("it names the checks and the three forms of the result file", () => {
    for (const w of ["Covered", "Nothing extra", "Order", "Forbidden"]) expect(p).toContain(w);
    expect(p).toContain("/r/plan-review.json");
    for (const k of ['"kind":"approve"', '"kind":"return"', '"kind":"person"'])
      expect(p).toContain(k);
  });

  test("it names the superfluous blocked_by rule and the unblock amendment", () => {
    expect(p).toContain("no dependency in code");
    expect(p).toContain("substantive remark");
    expect(p).toContain("name which `blocked_by` are superfluous");
    expect(p).toContain("not a reason to return a plan that is otherwise good");
    expect(p).toContain("approve and list the removal in `unblock`");
    expect(p).toContain('"unblock":[{"ticket":3,"blocked_by":[2]}]');
  });

  test("it merges a chain without parallel neighbours through `merge` in an approve, with the size exception", () => {
    expect(p).toContain("A chain with no parallel neighbours");
    expect(p).toContain("This is not a reason to return the plan either");
    expect(p).toContain("approve and list the chain in `merge`");
    expect(p).toContain("The same rule holds for a plan split too finely");
    expect(p).toContain('"merge":[{"tickets":[4,5]}]');
    expect(p).toContain("each naming two or more plan entries from 1");
    expect(p).toContain("members of different profiles");
    expect(p).toContain("makes a dependency cycle");
    expect(p).toContain("roughly over 800-1000 changed lines without tests");
    expect(p).toContain("Do not merge every chain unconditionally");
  });

  test("an approve result with a merge reads through the shared schema", () => {
    expect(parsePlanReview('{"kind":"approve","why":"ok","merge":[{"tickets":[1,2]}]}')).toEqual({
      kind: "approve",
      why: "ok",
      merge: [{ tickets: [1, 2] }],
    });
    expect(() =>
      parsePlanReview('{"kind":"approve","why":"ok","merge":[{"tickets":[1]}]}'),
    ).toThrow();
  });

  test("it says to call a person only for an unresolved real choice", () => {
    expect(p).toContain("Call a person only for an unresolved real choice");
    expect(p).toContain(
      "neither the Request text, nor the project's rules, nor the earlier decisions",
    );
    expect(p).toContain("two to five short options");
    expect(p).toContain("recommended option");
  });
});

describe("the end of a plan review Run", () => {
  test("approve", async () => {
    const [end] = await build(job(says('{"kind":"approve","why":"Every item is covered."}')));
    expect(end).toMatchObject({ review: { kind: "approve", why: "Every item is covered." } });
    expect(end.failed).toBeUndefined();
  });

  test("return with remarks", async () => {
    const [end] = await build(
      job(says('{"kind":"return","remarks":"Criterion 2 is not checkable."}')),
    );
    expect(end).toMatchObject({
      review: { kind: "return", remarks: "Criterion 2 is not checkable." },
    });
  });

  test("call a person with a question", async () => {
    const q = {
      kind: "person",
      question: { text: "Which colour?", options: ["Red", "Blue"], recommended: 2, why: "Blue." },
    };
    const [end] = await build(job(says(JSON.stringify(q))));
    expect(end).toMatchObject({ review: q });
  });

  test("an unparseable answer is a refusal: the review fails, nothing is approved", async () => {
    const [end] = await build(job(says("this is not json")));
    expect(end.review).toBeUndefined();
    expect(typeof end.failed).toBe("string");
    expect(end.failed).toContain("Invalid reviewer JSON");
    const kept = join(dir, "refused-shapes", `${RUN}.json`);
    expect(existsSync(kept)).toBe(true);
    expect(JSON.parse(readFileSync(kept, "utf8")).raw).toBe("this is not json");
  });

  test("a result of the wrong form is a refusal too", async () => {
    for (const bad of [
      '{"kind":"approve"}',
      '{"kind":"maybe","why":"x"}',
      '{"kind":"person","question":{"text":"Q","options":["A"],"recommended":1,"why":"w"}}',
      '{"kind":"person","question":{"text":"Q","options":["A","B"],"recommended":3,"why":"w"}}',
      '{"kind":"approve","why":"  "}',
    ]) {
      const [end] = await build(job(says(bad)));
      expect(end.review).toBeUndefined();
      expect(typeof end.failed).toBe("string");
    }
  });

  test("an agent that leaves no result fails the review", async () => {
    const [end] = await build(job("cat > /dev/null"));
    expect(end.review).toBeUndefined();
    expect(String(end.failed)).toContain("did not leave a readable result");
  });

  test("an agent that fails fails the review", async () => {
    const [end] = await build(job("cat > /dev/null\nexit 7"));
    expect(end.review).toBeUndefined();
    expect(typeof end.failed).toBe("string");
  });

  test("the diagnostic of a refusal stays out of the public text", () => {
    expect(() => parsePlanReview('{"kind":"approve","why":"ok","secret":1}')).toThrow();
    try {
      parsePlanReview("{");
    } catch (e) {
      expect((e as Error).message).not.toContain("secret");
    }
    expect(readdirSync(dir).length).toBeGreaterThan(0);
  });
});

describe("taking plan reviews", () => {
  test("a plan review hand-off is taken without a repository, a delegated one is not", () => {
    const cfg = RunnerConfig.parse({ agent_id: "A1" });
    expect(handoffDenied(cfg, handoff)).toBeUndefined();
    expect(handoffDenied(cfg, { ...handoff, delegation: { direction: "in" } })).toBeDefined();
  });

  test("its record names the Request and goes to the plan review routes", () => {
    const k = { handoff, end_key: "k", end: null, push_refusals: 0, last_push_refusal: null };
    expect(kept.keptName(k)).toBe("web#7");
    expect(kept.runKind(k)).toBe("plan-reviews");
    expect(kept.isRequestRun(k)).toBe(true);
  });

  test("the server's refusal of the planner's own family is a word, not a crash", () => {
    const refused = ClientError.fromServer(
      wire("work.rule", "A plan review goes to another agent of a different model family."),
    );
    expect(notForMe(refused)).toContain("different model family");
    expect(notForMe(ClientError.transport("down"))).toBeUndefined();
    expect(notForMe(ClientError.fromServer(wire("work.stale", "old")))).toBeUndefined();
  });
});

describe("the prompt of a later plan review round", () => {
  const later = {
    ...handoff,
    run: { ...handoff.run, round: 2 },
    feedback: "Mention the order in the spec.",
  };
  const p = planReviewPrompt(later, "/r/plan-review.json");
  const first = planReviewPrompt(handoff, "/r/plan-review.json");

  test("round 2 checks only the earlier remarks and carries them", () => {
    expect(p).toContain("Check only the remarks of the previous round");
    expect(p).toContain("Mention the order in the spec.");
    expect(first).toContain("round 1");
    expect(first).not.toContain("Check only the remarks");
  });

  test("criteria-form remarks go into approve notes, not a return", () => {
    expect(p).toContain("is never a reason to return: approve and put it in `notes`");
    expect(p).toContain('"notes":[{"ticket":1');
  });

  test("a return is allowed for the four grounds", () => {
    for (const g of [
      "does not solve the Request",
      "contradicts it",
      "omits a required part",
      "breaks a contract",
    ])
      expect(p).toContain(g);
  });

  test("checkability of criteria is no ground for a return", () => {
    expect(p).not.toContain("Checkable");
    expect(p).not.toContain("one condition that a reviewer can check");
  });
});

describe("the prompt of a plan review and waits_for", () => {
  test("a missing waits_for is a substantive remark; unblock stays on blocked_by", () => {
    const p = planReviewPrompt(handoff, "/r/plan-review.json");
    expect(p).toContain("names a Ticket or a PR of another Request as a prerequisite");
    expect(p).toContain("without a matching `waits_for`");
    expect(p).toContain("is a substantive remark");
    expect(p).toContain("concern only `blocked_by`");
  });
});
