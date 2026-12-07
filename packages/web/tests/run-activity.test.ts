/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run's activity as its story: notes start the steps, a hook's refusal is
// not a failure, the Runner's check goes to the end.

import {afterEach, beforeEach, expect, test} from "bun:test";
import {installDom} from "./fake-dom";

const {story, countsText, clock, splitCommand, splitPath, hookReason, unfence} = await import("../assets/work/run-activity.ts");
const {activityBody} = await import("../assets/work/activity-view.mjs");

const T0 = Date.parse("2026-12-06T10:00:00Z");
const TREE = "/Volumes/w/hitmeup/runs/01abc/agent/tree";
const HOOK = "PreToolUse:Bash hook error: Direct `sed` reads of source-code files are blocked (`a.mjs`). Use code_outline {path: \"a.mjs\"}.";
const CHECK = ["/usr/bin/env", "HOME=/Users/alex", "USER=alex", "/Users/alex/demo/check-ts.sh"];

let n = 0;
const at = (s: number) => T0 + s * 1000;
const e = (s: number, kind: string, title: string, state = "done", output?: string) =>
  ({n: ++n, at: at(s), kind, title, state, ...(output === undefined ? {} : {output})});

function sample() {
  n = 0;
  return [
    e(0, "other", "model set to sonnet", ""),
    e(0, "other", "effort set to medium", ""),
    e(1, "command", `cd ${TREE} && git status --short`, "done", "```console\n M a.ts\n```"),
    // Claude's tool results come in a Markdown code fence.
    e(5, "command", "sed -n 1,60p packages/web/a.mjs", "failed", "```\n" + HOOK + "\n```"),
    e(7, "read", `${TREE}/packages/web/assets/work/board.mjs`),
    e(14, "message", "Looking at how the fixture runs.", ""),
    e(16, "command", "cat ~/demo/check-ts.sh | head -30", "done", "#!/bin/bash"),
    e(20, "command", "bun test a.test.ts", "failed", "1 fail"),
    e(35, "edit", "packages/web/tests/a.test.ts"),
    e(40, "other", "prod-code: code_exec"),
    e(447, "message", "I rewrote the tests.", ""),
    e(448, "command", "/usr/bin/env HOME=/Users/alex USER=alex /Users/alex/demo/check-ts.sh", "done", "2116 pass"),
  ];
}

test("notes start steps; settings, refusals and the check are told apart", () => {
  const s = story(sample(), [{argv: CHECK, exit: 0, secs: 277.2}], at(500));
  expect(s.settings).toEqual(["model sonnet", "effort medium"]);
  expect(s.steps.map(x => x.note)).toEqual(["", "Looking at how the fixture runs.", "I rewrote the tests."]);
  expect(s.steps.map(x => x.key)).toEqual(["start", "n6", "n11"]);
  // A step ends where the next one starts; the last one where the check starts.
  expect(s.steps.map(x => [x.at, x.end])).toEqual([[at(1), at(14)], [at(14), at(447)], [at(447), at(448)]]);
  const [first, second] = s.steps;
  expect(first!.counts).toMatchObject({commands: 2, read: 1, blocked: 1, failed: 0});
  expect(first!.rows[0]!.output).toBe(" M a.ts");
  const refused = first!.rows[1]!;
  expect([refused.blocked, refused.failed, refused.output]).toEqual(["Direct `sed` reads of source-code files are blocked (`a.mjs`).", false, ""]);
  // The script read with cat is a command, not the check.
  expect(second!.rows.map(r => r.kind)).toEqual(["command", "command", "edit", "tool"]);
  expect(second!.counts).toMatchObject({commands: 2, changed: 1, tools: 1, failed: 1, blocked: 0});
  expect(s.checks).toHaveLength(1);
  expect(s.checks[0]).toMatchObject({kind: "check", passed: true, failed: false, secs: 277.2});
  expect(s.counts).toMatchObject({commands: 4, read: 1, changed: 1, tools: 1, blocked: 1, failed: 1, notes: 2});
  expect(countsText(s.counts)).toBe("4 commands · 1 file read · 1 file changed · 1 tool call");
});

test("a check matches a title cut at its limit and a failed check is a failure", () => {
  const argv = ["sh", "-c", `bun test ${"x".repeat(200)}`];
  const cut = `${argv.join(" ").slice(0, 159)}…`;
  const s = story([{n: 1, at: at(1), kind: "command", title: cut, state: "done"}], [{argv, exit: 1, secs: 9}], at(9));
  expect(s.steps).toHaveLength(0);
  expect(s.checks[0]).toMatchObject({n: 1, passed: false, failed: true});
});

test("the agent's own run of the check's command stays in its step", () => {
  const line = CHECK.join(" ");
  const entries = [
    {n: 1, at: at(1), kind: "command", title: line, state: "failed", output: "1 fail"},
    {n: 2, at: at(2), kind: "message", title: "Fixed it."},
    {n: 3, at: at(3), kind: "command", title: line, state: "done"},
  ];
  const s = story(entries, [{argv: CHECK, exit: 0, secs: 5}], at(9));
  expect(s.steps.map(x => x.rows.map(r => r.n))).toEqual([[1], []]);
  expect(s.checks.map(r => [r.n, r.passed])).toEqual([[3, true]]);
  expect(s.steps.map(x => x.end)).toEqual([at(2), at(3)]);
});

test("the Runner's titles match: spaces collapsed, a secret masked, a skipped check has none", () => {
  const spaced = ["sh", "-c", "bun  test\ta.ts"];
  const secret = ["/bin/tool", "--token=abc123"];
  const skipped = ["/bin/last"];
  const entries = [
    {n: 1, at: at(1), kind: "message", title: "Done."},
    {n: 2, at: at(2), kind: "command", title: "sh -c bun test a.ts", state: "done"},
    {n: 3, at: at(3), kind: "command", title: "/bin/tool --token=***", state: "failed", output: "bad"},
  ];
  const checks = [{argv: spaced, exit: 0, secs: 1}, {argv: secret, exit: 2, secs: 1}, {argv: skipped, exit: null, secs: 0, skipped: true, tail: "A check before it failed"}];
  const s = story(entries, checks, at(9));
  expect(s.steps[0]!.rows).toHaveLength(0);
  expect(s.checks.map(r => [r.n, r.passed, r.failed, !!r.skipped])).toEqual([[2, true, false, false], [3, false, true, false], [-1, false, false, true]]);
  // A skipped check has no entry: it says why and has no time of its own.
  expect(s.checks[2]).toMatchObject({text: "/bin/last", output: "A check before it failed", at: at(9)});
  expect(s.checks[2]!.secs).toBeUndefined();
});

test("a search is counted", () => {
  const s = story([{n: 1, at: at(1), kind: "search", title: "updateBoard"}], [], at(2));
  expect(s.counts.searches).toBe(1);
  expect(countsText(s.steps[0]!.counts)).toBe("1 search");
});

test("commands and paths lose the Run's copy of the code", () => {
  expect(splitCommand(`cd ${TREE} && wc -l a.ts`)).toEqual({place: "", text: "wc -l a.ts"});
  expect(splitCommand("cd packages/web && bun test")).toEqual({place: "packages/web", text: "bun test"});
  expect(splitCommand("ls")).toEqual({place: "", text: "ls"});
  expect(splitPath(`${TREE}/packages/web/a.mjs`)).toEqual({place: "packages/web/", text: "a.mjs"});
  expect(splitPath("run/report.md")).toEqual({place: "run/", text: "report.md"});
  expect(hookReason("1 fail")).toBe("");
  expect(hookReason(undefined)).toBe("");
  expect(hookReason("PreToolUse:Bash hook error: ")).toBe("The hook gave no reason.");
});

test("an output loses its code fence, also when its start was dropped", () => {
  expect(unfence("```\nok\n```")).toBe("ok");
  expect(unfence("```console\n157 a.ts\n```")).toBe("157 a.ts");
  expect(unfence("… earlier output dropped\n```bash\nb\n```")).toBe("… earlier output dropped\nb");
  expect(unfence("… earlier output dropped\nlast line\n```")).toBe("… earlier output dropped\nlast line");
  expect(unfence("plain\ntext")).toBe("plain\ntext");
  // Backticks of an output that has no fence of its own stay.
  expect(unfence("# Notes\n```\ncode\n```")).toBe("# Notes\n```\ncode\n```");
  expect(unfence("```\n```")).toBe("");
});

test("times count from the Run's start", () => {
  expect(clock(at(7), T0)).toBe("0:07");
  expect(clock(at(448), T0)).toBe("7:28");
  expect(clock(at(3725), T0)).toBe("1:02:05");
  expect(clock(at(-5), T0)).toBe("0:00");
});

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());

const run = (extra: object = {}) => ({
  created_at: new Date(T0).toISOString(), ended_at: new Date(at(500)).toISOString(),
  activity: {source: "claude_stream", total: 12, entries: sample()},
  facts: {checks: [{argv: CHECK, exit: 0, secs: 277.2}]}, ...extra,
});

test("the view draws the counts, folds the steps and ends with the check", () => {
  const body = activityBody(run(), false);
  expect(body.querySelector(".act-counts")!.textContent).toContain("4 commands · 1 file read · 1 file changed · 1 tool call · 2 notes");
  expect(body.querySelector(".act-counts")!.textContent).toContain("1 blocked by hook");
  const steps = body.querySelectorAll(".act-step");
  expect(steps.map(s => s.dataset.key)).toEqual(["start", "n6", "n11"]);
  // A step with a failure is open; the others are folded.
  expect(steps.map(s => !!(s as any).open)).toEqual([false, true, false]);
  expect(steps[0]!.querySelector(".act-note")!.textContent).toBe("Start");
  expect(steps[0]!.querySelector(".act-span")!.textContent).toBe("0:01–0:14");
  const refused = steps[0]!.querySelector(".act-row--blocked")!;
  expect(refused.dataset.key).toBe("e4");
  expect(refused.querySelector(".act-why")!.textContent).toContain("are blocked");
  expect(refused.querySelector(".console")).toBeNull();
  // A note with no action after it has nothing to unfold.
  expect(steps[2]!.className).toContain("act-step--note");
  expect([steps[2]!.querySelector(".act-rows"), steps[2]!.querySelector(".act-sum")]).toEqual([null, null]);
  const check = body.querySelector(".act-check--ok")!;
  expect(check.textContent).toContain("Check passed");
  expect(check.textContent).toContain("277 s · 7:28");
});

test("a live Run keeps its last step open and says it goes on", () => {
  const live = run({facts: {}, activity: {source: "claude_stream", total: 20, entries: sample().slice(0, 9)}});
  const body = activityBody(live, true, at(60));
  const steps = body.querySelectorAll(".act-step");
  const last = steps.at(-1)!;
  expect((last as any).open).toBe(true);
  expect(last.querySelector(".act-span")!.textContent).toBe("0:14–now");
  // Earlier entries are not shown: the list says so.
  expect(body.querySelector(".act-cut")!.textContent).toBe("The first 11 entries are not shown. The counts are for the last 9.");
  expect(steps[0]!.querySelector(".act-note")!.textContent).toBe("Earlier actions");
  expect(body.querySelector(".act-checks")).toBeNull();
});

test("the cut is told also when the first kept entry is a note", () => {
  const entries = sample().slice(5, 9);
  const body = activityBody(run({facts: {}, activity: {source: "claude_stream", total: 12, entries}}), false);
  expect(body.querySelectorAll(".act-step").map(s => s.dataset.key)).toEqual(["n6"]);
  expect(body.querySelector(".act-cut")!.textContent).toContain("The first 8 entries are not shown");
});

test("a skipped check is drawn with no entry of its own", () => {
  const facts = {checks: [{argv: CHECK, exit: 1, secs: 3}, {argv: ["/bin/last"], exit: null, secs: 0, skipped: true}]};
  const body = activityBody(run({facts}), false);
  const cards = body.querySelectorAll(".act-check");
  expect(cards.map(c => [c.dataset.key, c.className])).toEqual([["e12", "act-check act-check--failed"], ["c1", "act-check act-check--skipped"]]);
  expect(cards[1]!.textContent).toContain("Check skipped");
});

test("a refresh keeps a details as the person left it, else it follows its default", async () => {
  const {sync, noteToggle} = await import("../assets/work/reconcile.mjs");
  const fold = (open: boolean, follow = true) => {
    const d = document.createElement("details");
    d.dataset.key = "n6";
    if (follow) d.dataset.fold = "follow";
    if (open) d.setAttribute("open", "");
    d.append(document.createElement("summary"), "note");
    return d;
  };
  const touch = (d: any) => noteToggle({target: d.firstElementChild});
  // Closed by the person, open by default in the new render: it stays closed.
  const closed = fold(false);
  touch(closed);
  sync(closed, fold(true));
  expect(closed.hasAttribute("open")).toBe(false);
  // Opened by the person, folded by default: it stays open.
  const opened = fold(true);
  touch(opened);
  sync(opened, fold(false));
  expect(opened.hasAttribute("open")).toBe(true);
  // Not touched: a live step folds when the next one starts, and opens when it fails.
  const live = fold(true);
  sync(live, fold(false));
  expect(live.hasAttribute("open")).toBe(false);
  sync(live, fold(true));
  expect(live.hasAttribute("open")).toBe(true);
  // Not touched and not marked to follow: it opens with the render but stays open.
  const plain = fold(true, false);
  sync(plain, fold(false, false));
  expect(plain.hasAttribute("open")).toBe(true);
});

test("a successful command that prints a hook's text is no refusal", () => {
  const s = story([{n: 0, at: at(1), kind: "command", title: "cat log.txt", state: "done", output: HOOK}], [], at(2));
  expect(s.steps[0]!.rows[0]).toMatchObject({blocked: "", failed: false, output: HOOK});
  // A refusal whose start was cut is still found.
  const cut = story([{n: 1, at: at(1), kind: "command", title: "sed -n 1p a", state: "failed", output: `… earlier output dropped\n${HOOK}\n\`\`\``}], [], at(2));
  expect(cut.steps[0]!.rows[0]!.blocked).toContain("are blocked");
});

test("a check's fact decides its card, and the first entry can be a check", () => {
  const stopped = "/bin/check wrote more than 100 bytes and was stopped";
  const entries = [{n: 0, at: at(1), kind: "command", title: "/bin/check", state: "running", output: "partial"}];
  const s = story(entries, [{argv: ["/bin/check"], exit: null, secs: 4, tail: stopped}], at(9));
  expect(s.checks[0]).toMatchObject({n: 0, running: false, passed: false, failed: true, output: `partial\n${stopped}`});
  // A stopped check says why even when its output had the same words before.
  const said = story([{...entries[0]!, output: stopped}], [{argv: ["/bin/check"], exit: null, tail: stopped}], at(9));
  expect(said.checks[0]!.output).toBe(`${stopped}\n${stopped}`);
  // A control character in an argument is not in the title.
  const ctl = story([{n: 1, at: at(1), kind: "command", title: "/bin/checkx"}], [{argv: ["/bin/check\u0007x"], exit: 0}], at(9));
  expect(ctl.checks[0]!.n).toBe(1);
  const body = activityBody(run({activity: {source: "claude_stream", total: 1, entries}, facts: {checks: [{argv: ["/bin/check"], exit: 0, secs: 4}]}}), false);
  const card = body.querySelector(".act-check")!;
  expect([card.dataset.key, card.className]).toEqual(["e0", "act-check act-check--ok"]);
  expect(card.textContent).toContain("4 s · 0:01");
});

test("a masked title matches its check word by word, not by its program", () => {
  const checks = [{argv: ["bun", "test", "--url=https://u:abc123@h/test"], exit: 0}];
  const n = (title: string) => story([{n: 1, at: at(1), kind: "command", title}], checks, at(2)).checks[0]!.n;
  expect(n("bun test --url=https://***@h/test")).toBe(1);
  // What follows the masked part counts too.
  expect(n("bun test --url=https://***@h/build")).toBe(-1);
  // The agent's `bun run build` is not the Runner's `bun test`.
  expect(n("bun run build")).toBe(-1);
  // A short title that ends with "…" was not cut: it is the agent's own.
  expect(n("bun test --url…")).toBe(-1);
});
