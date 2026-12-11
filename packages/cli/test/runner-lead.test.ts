/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead Run: its prompt (the six decisions, the tool hints, the rule for
// criteria a review could not check), its data files, the strict reading of
// its one decision, and a refusal that names schema fields only and is kept
// on the machine like a shape refusal.

import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerConfig } from "../src/runner-config.ts";
import { Job } from "../src/runner-job.ts";
import { leadDecide, parseDecision } from "../src/runner-lead.ts";
import { LEAD_FILES, leadPrompt, writeLeadData } from "../src/runner-lead-prompt.ts";
import { setReadOnly } from "../src/runner-lead-tree.ts";
import { handoffDenied } from "../src/runner-start.ts";
import { ValidationFailure } from "../src/runner-validation.ts";
import { CANDIDATE, DECISIONS, LEAD_RUN, leadHandoff } from "./runner-lead-support.ts";
import { agent } from "./runner-support.ts";

const h = leadHandoff();

describe("the lead prompt", () => {
  const p = leadPrompt(h, "/r/data", "/r/lead-decision.json");

  test("it describes all six decisions with their forms", () => {
    for (const k of ["rewrite", "split", "replan", "close", "accept", "ask"])
      expect(p).toContain(`"kind":"${k}"`);
    expect(p).toContain("Rewrite it precisely");
    expect(p).toContain("two or more new Tickets");
    expect(p).toContain("already done by another Ticket that is in main");
    expect(p).toContain('"outcome":"cancelled"');
    expect(p).toContain("on real evidence only: a check result, a CI result, or tests you ran");
    expect(p).toContain("neither the project's rules nor the earlier decisions and answers settle");
    expect(p).toContain("two to five short options");
    expect(p).toContain("the option you recommend");
    expect(p).toContain("/r/lead-decision.json");
  });

  test("its split example has two Tickets and passes the strict reading", () => {
    const form = /\{"kind":"split".*?\}\]\}/.exec(p)?.[0];
    expect(form).toBeDefined();
    const d = parseDecision(h, form ?? "");
    expect(d.kind === "split" && d.tickets.length).toBe(2);
  });

  test("it closes only when all the work left is in main; a part in main is rewritten or split", () => {
    expect(p).toContain("all of the work still left is already done by another Ticket");
    expect(p).toContain("When another Ticket in main did only a part of the work, do not close");
    expect(p).toContain("a rewrite (or a split) that asks only for what is still missing");
  });

  test("it includes the install's agent tool hints", () => {
    expect(p).toContain("# Tool hints for this install");
    expect(p).toContain("nodekit exec -- bun test FILE");
    const none = leadPrompt(leadHandoff({ agent_tool_hints: "" }), "/d", "/r.json");
    expect(none).not.toContain("# Tool hints for this install");
  });

  test("it tells the lead to run the tests a review could not check on the build node, and report them in the reason", () => {
    expect(p).toContain("cannot_check because tests were not run");
    expect(p).toContain("run those tests in a copy of the code on the build node");
    expect(p).toContain("write the outcome into the reason");
    expect(p).toContain("Accept is then allowed on that evidence");
  });

  test("it names the cause, the round, the pinned copy and every data file", () => {
    expect(p).toContain("web#3");
    expect(p).toContain("criteria cannot be checked");
    expect(p).toContain("lead round 1 of at most 2");
    expect(p).toContain("pinned, read-only copy of the repository");
    for (const n of Object.keys(LEAD_FILES)) expect(p).toContain(`- ${n}:`);
  });

  test("the project's rules come with it", () => {
    const ruled = leadHandoff();
    ruled.rules = { text: "Never touch the billing module.", entries: [] };
    const q = leadPrompt(ruled, "/d", "/r.json");
    expect(q).toContain("Never touch the billing module.");
    expect(q).toContain("# Rules of this run");
  });
});

test("the pinned copy is read-only while the lead runs, and writable again to be removed", () => {
  const tree = mkdtempSync(join(tmpdir(), "hmu-lead-tree-"));
  mkdirSync(join(tree, "src"));
  writeFileSync(join(tree, "src", "page.ts"), "export {};\n");
  writeFileSync(join(tree, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  const mode = (p: string) => statSync(join(tree, p)).mode & 0o777;
  setReadOnly(tree, true);
  for (const p of ["", "src", "src/page.ts", "run.sh"]) expect(mode(p) & 0o222).toBe(0);
  expect(mode("run.sh")).toBe(0o555);
  setReadOnly(tree, false);
  for (const p of ["", "src", "src/page.ts", "run.sh"]) expect(mode(p) & 0o200).toBe(0o200);
  rmSync(tree, { recursive: true });
  expect(existsSync(tree)).toBe(false);
});

test("the hand-off is written as data files", () => {
  const dir = mkdtempSync(join(tmpdir(), "hmu-lead-data-"));
  writeLeadData(h, dir);
  const read = (n: string) => JSON.parse(readFileSync(join(dir, n), "utf8"));
  expect(read("request.json").text).toContain("Acme Bakery");
  expect(read("ticket.json")).toMatchObject({
    name: "web#3",
    cause: "cannot_check",
    candidate: CANDIDATE,
    round: 1,
    rounds_max: 2,
    base_sha: "a".repeat(40),
  });
  expect(read("runs.json")[0].note).toBe("Wrote the page and its test.");
  expect(read("people.json")[0].text).toBe("Sort by first name.");
  expect(read("tickets.json")[0].name).toBe("web#2");
  expect(read("earlier.json")).toEqual([]);
});

describe("the strict reading of the decision", () => {
  for (const [kind, d] of Object.entries(DECISIONS)) {
    test(`a valid ${kind} is read`, () => {
      expect(parseDecision(h, JSON.stringify(d)).kind).toBe(kind as never);
    });
  }

  const refusal = (raw: string) => {
    try {
      parseDecision(h, raw);
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationFailure);
      return (e as ValidationFailure).publicText;
    }
    throw new Error("not refused");
  };

  test("not JSON, two objects, or a duplicate key is refused by position", () => {
    expect(refusal("this is not json")).toMatch(/^Invalid lead JSON at line 1, column \d+/);
    expect(refusal(`${JSON.stringify(DECISIONS.replan)} {}`)).toContain("Invalid lead JSON");
    expect(refusal('{"kind":"replan","reason":"a","reason":"b"}')).toContain("Invalid lead JSON");
    expect(refusal("[]")).toBe("Lead decision must be an object.");
  });

  test("an unknown field is refused without naming the input's own key", () => {
    const why = refusal(JSON.stringify({ ...DECISIONS.replan, secretplan: 1 }));
    expect(why).toBe("Lead decision contains an unknown field.");
    expect(why).not.toContain("secretplan");
  });

  test("an unknown kind names the six kinds", () => {
    const why = refusal('{"kind":"merge","reason":"x"}');
    expect(why).toContain("kind must be one of rewrite, split, replan, close, accept, ask");
    expect(why).not.toContain("merge");
  });

  test("a missing field and a broken limit name the schema field", () => {
    expect(refusal('{"kind":"replan"}')).toBe("Lead decision.reason is missing.");
    const ask = { ...DECISIONS.ask, options: ["Only one"] };
    expect(refusal(JSON.stringify(ask))).toContain("Give two to five options.");
    const rec = { ...DECISIONS.ask, recommended: 3 };
    expect(refusal(JSON.stringify(rec))).toContain("`recommended` is not one of the options.");
    const split = { ...DECISIONS.split, tickets: [(DECISIONS.split.tickets as unknown[])[0]] };
    expect(refusal(JSON.stringify(split))).toContain("A split needs at least two Tickets.");
  });

  test("an accept of another candidate, or with none, is refused", () => {
    const other = { ...DECISIONS.accept, candidate: "01HOTHEROTHEROTHEROTHEROTH" };
    expect(refusal(JSON.stringify(other))).toBe(
      "Lead decision.candidate is not the Ticket's current candidate.",
    );
    const none = leadHandoff();
    (none.ticket as Record<string, unknown>).candidate = null;
    expect(() => parseDecision(none, JSON.stringify(DECISIONS.accept))).toThrow(
      "the Ticket has no candidate to accept",
    );
  });
});

describe("the lead agent's run", () => {
  const dir = mkdtempSync(join(tmpdir(), "hmu-lead-run-"));
  const job = (script: string) =>
    new Job({
      cfg: RunnerConfig.parse({ agent_id: "A1", prompt: "stdin" }),
      state: dir,
      addr: "bakery/coordinator",
      handoff: h,
      argv: [agent(dir, `lead-${Math.random().toString(36).slice(2)}`, script)],
      managed: false,
      cancel: new Promise<string>(() => {}),
    });
  const folders = () => {
    const scope = mkdtempSync(join(dir, "scope-"));
    const [tree, data] = [join(scope, "tree"), join(scope, "data")];
    mkdirSync(tree);
    mkdirSync(data);
    writeLeadData(h, data);
    return [tree, data, scope] as const;
  };

  test("the decision the agent leaves is the end, read from its result file", async () => {
    const script =
      'cat > /dev/null\ntest -f "$HMU_LEAD_DATA/ticket.json" || exit 3\n' +
      `printf '%s' '${JSON.stringify(DECISIONS.replan)}' > "$HMU_LEAD_RESULT"`;
    const end = await leadDecide(job(script), ...folders());
    expect(end).toEqual({
      decision: { kind: "replan", reason: "The plan misses the data source." },
    });
  });

  test("an invalid result fails with the public refusal and keeps the raw result here", async () => {
    const raw = '{"kind":"replan","reason":"r","why":"x"}';
    const script = `cat > /dev/null\nprintf '%s' '${raw}' > "$HMU_LEAD_RESULT"`;
    const err = await leadDecide(job(script), ...folders()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Lead decision contains an unknown field.");
    const keptFile = join(dir, "refused-shapes", `${LEAD_RUN}.json`);
    expect(existsSync(keptFile)).toBe(true);
    expect(JSON.parse(readFileSync(keptFile, "utf8")).raw).toBe(raw);
  });

  test("no result file is a failure that says so", async () => {
    const err = await leadDecide(job("cat > /dev/null"), ...folders()).catch((e: Error) => e);
    expect((err as Error).message).toContain("The lead did not leave a readable result");
  });
});

test("a lead hand-off for a repository the owner did not allow is denied", () => {
  const cfg = RunnerConfig.parse({
    agent_id: "A1",
    repos: { bakery: { url: "/tmp/bakery.git", base: "main" } },
  });
  expect(handoffDenied(cfg, h)).toBeUndefined();
  const other = leadHandoff();
  (other.repo as Record<string, unknown>).url = "/tmp/elsewhere.git";
  expect(handoffDenied(cfg, other)).toBe(
    "The repository differs from the Coordinator's approved binding.",
  );
});
