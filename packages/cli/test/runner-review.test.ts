/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A reviewer that cannot write the verdict file gives the verdict as its last
// message. The Runner finds the JSON in it and reads it as strictly as the file.

import { describe, expect, test } from "bun:test";
import { changesPrompt, readVerdict, reviewPrompt, verdictInWords } from "../src/runner-review.ts";

const MET = '{"criteria":[{"id":"c1","outcome":"met"}]}';
const MAX = 64 * 1024;
const handoff = { ticket: { criteria: [{ id: "c1", text: "it opens" }] } };

describe("a verdict given as the last message", () => {
  test("the JSON alone, in a fenced block, or after other words is found", () => {
    expect(verdictInWords(` ${MET}\n`, MAX)).toBe(MET);
    expect(verdictInWords(`The verdict:\n\`\`\`json\n${MET}\n\`\`\`\nDone.`, MAX)).toBe(MET);
    expect(verdictInWords(`I could not write the file.\n${MET}`, MAX)).toBe(MET);
    // Of two blocks, the last one is the verdict.
    const two = `\`\`\`json\n{"draft":true}\n\`\`\`\nthen\n\`\`\`\n${MET}\n\`\`\``;
    expect(verdictInWords(two, MAX)).toBe(MET);
    // What is found reads as the file does.
    const found = verdictInWords(`Here it is: ${MET}`, MAX) ?? "";
    expect(readVerdict(handoff, found, ["c1"]).criteria[0]?.outcome).toBe("met");
  });

  test("words with no verdict, other JSON, and a message over the bound give nothing", () => {
    for (const words of [
      "",
      "All four criteria are met. I could not write verdict.json.",
      '{"status":"ok"}',
      '{"criteria":"all met"}',
      "[1, 2]",
      `${MET} and then {"more":1}`,
    ]) {
      expect([words, verdictInWords(words, MAX)]).toEqual([words, undefined]);
    }
    expect(verdictInWords(MET, MET.length - 1)).toBeUndefined();
  });

  test("the reviewer is told where the verdict goes when it cannot write the file", () => {
    const p = reviewPrompt(handoff, "/r/verdict.json", "a".repeat(40), ["c1"], "");
    expect(p).toContain(
      "Write a JSON verdict to /r/verdict.json. If you cannot write that file, give the verdict as your last message: the JSON only, with no other text.",
    );
    expect(p.trimEnd()).toEndWith("Then stop.");
  });

  test("the ocr remarks are data to judge; a step that did not run is said, with why", () => {
    const ran = changesPrompt("b".repeat(40), "a".repeat(40), "/r/paths", undefined, {
      file: "/r/ocr-review.txt",
      record: { ran: true, remarks: 3, secs: 2 },
    });
    expect(ran).toContain("/r/ocr-review.txt");
    expect(ran).toContain("HMU_REVIEW_OCR");
    expect(ran).toContain("data from a tool");
    expect(ran).toContain("judge each remark");
    const not = changesPrompt("b".repeat(40), "a".repeat(40), "/r/paths", undefined, {
      record: { ran: false, secs: 0, reason: "the command failed" },
    });
    expect(not).toContain("did not run: the command failed");
    expect(not).toContain("goes on without it");
    const plain = changesPrompt("b".repeat(40), "a".repeat(40), "/r/paths");
    expect(plain).not.toContain("ocr");
  });

  test("check evidence keeps the argv as it ran, beside its masked shown line", () => {
    const argv = ["env", "API_TOKEN=s3cret", "true"];
    const check = { argv, shown: "env API_TOKEN=*** true", status: "passed", exit: 0 };
    const h = { ...handoff, candidate: { checks: [check] } };
    const p = reviewPrompt(h, "/r/verdict.json", "a".repeat(40), ["c1"], "");
    expect(p).toContain(`Runner check evidence for candidate ${"a".repeat(40)}.`);
    expect(p).toContain(JSON.stringify([check]));
  });

  test("the reviewer is not to return for untouched files and checks what the output answers", () => {
    const check = { argv: ["true"], shown: "true", status: "passed", exit: 0 };
    const withChecks = { ...handoff, candidate: { checks: [check] } };
    const p = reviewPrompt(withChecks, "/r/v.json", "a".repeat(40), ["c1"], "");
    expect(p).toContain("for something that lives in files the candidate did not touch");
    expect(p).toContain("The changed-path list is given and it is complete.");
    expect(p).toContain("Decide the criteria that this output can answer");
    expect(p).toContain("Do not mark them cannot_check or not_met for a missing report.");
    // No check output: the second instruction is not given.
    const none = reviewPrompt(handoff, "/r/v.json", "a".repeat(40), ["c1"], "");
    expect(none).toContain("files the candidate did not touch");
    expect(none).not.toContain("Decide the criteria that this output can answer");
  });

  test("the report of a resubmitted candidate is named only when the hand-off has it", () => {
    const h = { ...handoff, fix_report: { run: "r1", report: "No code change is needed." } };
    const p = reviewPrompt(h, "/r/v.json", "a".repeat(40), ["c1"], "");
    expect(p).toContain("fix_report");
    expect(p).toContain("It is the newest report. Read it first.");
    const plain = reviewPrompt(handoff, "/r/v.json", "a".repeat(40), ["c1"], "");
    expect(plain).not.toContain("fix_report");
    expect(plain).not.toContain("newest report");
  });
});
