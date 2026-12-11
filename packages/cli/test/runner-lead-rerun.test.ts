/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A lead Run that leaves a repeat request gets the Runner's result in the same
// session before it gives its decision. The session is the one leadRun uses.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_REQUESTS_PER_REVIEW, REPEAT_MAX, type RepeatRequest } from "@hitmeup/proto";
import { Done } from "../src/runner-exec.ts";
import { leadSession, leadWords } from "../src/runner-lead.ts";
import { leadRepeatSection } from "../src/runner-lead-rerun.ts";
import { type RepeatHost, runRepeats } from "../src/runner-rerun.ts";

const handoff = {
  ticket: { cause: "cannot_check" },
  profile: { name: "ts", checks: [["bun", "test", "{changed_paths}"]], timeout_s: 60 },
};

const host: RepeatHost = {
  handoff,
  async prepare(name) {
    const scope = mkdtempSync(join(tmpdir(), `lead-${name}-`));
    return { dir: scope, scope, drop: () => rmSync(scope, { recursive: true, force: true }) };
  },
  async watched(argv) {
    return [0, new Done(0, `${argv[2]}:\n(pass) a\n`, "", undefined, 0.1)];
  },
};

const decision = JSON.stringify({ kind: "replan", reason: "the criterion is unclear" });

/** The lead session whose turns leave `files` in order (undefined: no request, the decision). */
function lead(files: (string | undefined)[]) {
  const ran: RepeatRequest[] = [];
  let turn = 0;
  const session = leadSession(
    handoff,
    "decision.json",
    () => decision,
    () => files[turn++],
    () => undefined,
    (req) => {
      ran.push(req);
      return runRepeats(host, req, () => ({ load1: 2, load5: 1, load15: 0.5, cpus: 4 }));
    },
  );
  return { follow: session.follow, ran, session };
}
const ask = (times: number) => JSON.stringify({ tests: ["a/x.test.ts"], times, one_by_one: true });

describe("a lead's repeat request", () => {
  test("a valid request is run N times and its result comes before the decision", async () => {
    const l = lead([ask(3), undefined]);
    const next = (await l.follow("")) ?? "";
    expect(l.ran).toHaveLength(1);
    for (const n of [1, 2, 3]) expect(next).toContain(`Repeat ${n}/3: passed`);
    expect(next).not.toContain("Repeat 4/3");
    expect(next).toContain("load before: 2.00 1.00 0.50 on 4 CPUs");
    expect(next).toContain("Give your decision");
    expect(next).not.toContain("verdict");
    // The next turn leaves no request: the session ends and the decision is read.
    expect(await l.follow("")).toBeUndefined();
    expect(l.session.result("").kind).toBe("replan");
  });

  test("more than 10 repeats is refused with the limit stated and nothing runs", async () => {
    const l = lead([ask(REPEAT_MAX + 1)]);
    const next = (await l.follow("")) ?? "";
    expect(l.ran).toHaveLength(0);
    expect(next).toContain(`times is at most ${REPEAT_MAX}.`);
    expect(next).toContain("refused");
    expect(next).toContain("Give your decision");
  });

  test("requests per lead Run are bounded", async () => {
    const l = lead([ask(1), ask(1), ask(1), ask(1)]);
    for (let i = 0; i < MAX_REQUESTS_PER_REVIEW; i++) await l.follow("");
    const over = (await l.follow("")) ?? "";
    expect(l.ran).toHaveLength(MAX_REQUESTS_PER_REVIEW);
    expect(over).toContain("lead Run");
    expect(over).toContain("not run");
  });

  test("the lead prompt describes the request, the cap and the per-Run limit", () => {
    // The section is part of the real lead prompt.
    const p = leadWords(handoff, "decision.json", true);
    expect(p).toContain("rerun.json");
    expect(p).toContain("HMU_RUN_RERUN");
    expect(p).toContain(`1 to ${REPEAT_MAX}`);
    expect(p).toContain("refused");
    expect(p).toContain(`At most ${MAX_REQUESTS_PER_REVIEW} repeat requests`);
    expect(p).toContain("adds no decision kind");
    // Only a cannot_check Ticket, and only a program that keeps a session, is told of it.
    expect(leadRepeatSection({ ticket: { cause: "stronger_failed" } })).toBe("");
    expect(leadRepeatSection(handoff, false)).toBe("");
    expect(leadWords(handoff, "decision.json", false)).not.toContain("rerun.json");
    expect(leadWords({ ticket: { cause: "stronger_failed" } }, "d.json", true)).not.toContain(
      "rerun.json",
    );
  });

  test("a refused decision goes back to the lead, then the Run fails", async () => {
    const s = leadSession(
      handoff,
      "decision.json",
      () => '{"kind":"nope"}',
      () => undefined,
      () => undefined,
      async () => "",
    );
    expect(await s.follow("")).toContain("refused");
    expect(() => s.result("")).toThrow("did not give a valid decision");
  });
});
