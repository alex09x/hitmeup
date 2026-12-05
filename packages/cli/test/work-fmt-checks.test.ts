/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The card of a Ticket: failed checks with the end of their output, passed
// and skipped checks short, the conflict of a candidate, the Queue's refusal.

import { describe, expect, test } from "bun:test";
import { checkReport } from "@hitmeup/proto";
import { ticket } from "../src/work-fmt.ts";
import { checks, conflicts, refusal } from "../src/work-fmt-checks.ts";

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
const base = "a".repeat(40);

describe("a failed check on the card", () => {
  test("shows its command, its exit code and the last 40 lines, and marks the cut", () => {
    const text = checks([{ argv: ["bun", "test"], exit: 2, secs: 1, tail: numbered(100) }]);
    const lines = text.split("\n").filter((l) => l !== "");
    expect(lines[0]).toBe("  failed (2): bun test");
    expect(lines[1]).toBe("    | … 60 earlier lines cut, the last 40 shown");
    expect(lines).toHaveLength(2 + 40);
    expect(lines[2]).toBe("    | line 61");
    expect(lines.at(-1)).toBe("    | line 100");
  });

  test("marks no cut when the whole output fits", () => {
    const text = checks([{ argv: ["bun", "test"], exit: 1, secs: 1, tail: numbered(40) }]);
    expect(text).not.toContain("cut");
    expect(text.split("\n").filter((l) => l.startsWith("    | "))).toHaveLength(40);
  });

  test("masks a secret-looking value like the run notes do", () => {
    const tail = 'ok\nexport GITHUB_TOKEN=ghp_abcSECRET && run\n{"password":"hunter2"}';
    const text = checks([{ argv: ["run"], exit: 1, secs: 1, tail }]);
    expect(text).toContain("    | export GITHUB_TOKEN=*** && run");
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("hunter2");
    const json = checkReport.failed([{ argv: ["run"], exit: 1, tail }]);
    expect(JSON.stringify(json)).not.toContain("SECRET");
    expect(json[0]?.output.at(-1)).toBe('{"password":"***"}');
  });

  test("keeps every output line one safe, indented line", () => {
    const text = checks([{ argv: ["x"], exit: 1, secs: 1, tail: "a\x1b[2J\rb\n\x07bell\nnext" }]);
    for (const l of text.split("\n").filter((l) => l !== "")) expect(l).toMatch(/^ {2,4}\S/);
    expect(text).not.toContain("\x1b");
    expect(text).not.toContain("\x07");
  });

  test("marks a long line that was cut, in the text and in the JSON", () => {
    const tail = `short\n${"x".repeat(700)}`;
    const text = checks([{ argv: ["run"], exit: 1, secs: 1, tail }]);
    expect(text).toContain("    | … 1 long line cut to 600 characters\n");
    const json = checkReport.failed([{ argv: ["run"], exit: 1, tail }]);
    expect([json[0]?.truncated, json[0]?.chars_cut, json[0]?.lines_cut]).toEqual([true, 1, 0]);
    expect(json[0]?.output.at(-1)).toHaveLength(600);
  });

  test("marks output the Queue cut before it was kept", () => {
    const item = { argv: ["run"], exit: 1, secs: 1, tail: "end", tail_cut: true };
    expect(checks([item])).toContain("    | … earlier output was cut before it was kept\n");
    const json = checkReport.failed([item]);
    expect([json[0]?.truncated, json[0]?.tail_cut]).toEqual([true, true]);
    const card = refusal({ failed_checks: json, conflict: [] });
    expect(card).toContain("earlier output was cut before it was kept");
  });

  test("a stopped check gets the long form too", () => {
    const text = checks([{ argv: ["slow"], exit: null, secs: 9, tail: numbered(50) }]);
    expect(text).toContain("  stopped: slow");
    expect(text).toContain("10 earlier lines cut");
  });
});

describe("a passed or skipped check stays short", () => {
  test("a passed check shows three lines at most, with no mark", () => {
    const text = checks([{ argv: ["true"], exit: 0, secs: 1, tail: numbered(100) }]);
    expect(text.split("\n").filter((l) => l !== "")).toEqual([
      "  passed: true",
      "    | line 98",
      "    | line 99",
      "    | line 100",
    ]);
  });

  test("a skipped check shows its command only", () => {
    const text = checks([{ argv: ["later"], exit: null, skipped: true, tail: "said" }]);
    expect(text).toBe("  not run: later\n");
  });
});

describe("a conflict on the card", () => {
  test("names the base and the conflicted files", () => {
    const text = conflicts([{ base, paths: ["NOTES.md", "src/a.ts"], diff: null }]);
    expect(text).toBe(
      `  conflict: the candidate did not merge with base ${base}, 2 files:\n    - NOTES.md\n    - src/a.ts\n`,
    );
  });

  test("shows nothing for no evidence, and makes a path safe", () => {
    expect(conflicts(null)).toBe("");
    expect(conflicts([])).toBe("");
    expect(conflicts([{ base, paths: ["a\nb"], diff: null }])).toContain("    - a b\n");
  });

  test("a Run's conflict and the Queue's refusal are in the Ticket card", () => {
    const card = ticket({
      name: "site#1",
      state: "ready",
      rev: 3,
      title: "T",
      thread_id: "th",
      runs: [
        {
          id: "r".repeat(26),
          fence: 1,
          state: "done",
          by: "bob",
          facts: { checks: [], conflicts: [{ base, paths: ["NOTES.md"], diff: null }] },
        },
      ],
      queue_refusal: {
        candidate: "q".repeat(26),
        failed_checks: [
          { argv: ["bun", "test"], exit: 1, output: ["boom"], truncated: true, lines_cut: 7 },
        ],
        conflict: [{ base, files: ["lib.ts"] }],
      },
    });
    expect(card).toContain(`conflict: the candidate did not merge with base ${base}, 1 file:`);
    expect(card).toContain("    - NOTES.md");
    expect(card).toContain("Queue refused the candidate (candidate run qqqqqqqq):");
    expect(card).toContain(
      "  failed (1): bun test\n    | … 7 earlier lines cut, the last 1 shown\n    | boom\n",
    );
    expect(card).toContain("    - lib.ts");
  });

  test("a Ticket the Queue did not refuse shows no refusal", () => {
    expect(refusal(null)).toBeUndefined();
    expect(refusal({ failed_checks: [], conflict: [] })).toBeUndefined();
  });
});
