/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A result whose checks failed is kept: the next Run of the Ticket starts from
// it and is told what the check refused. A result that fails only on
// formatting is fixed by the Runner's format_fix with no second agent Run.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { agent, pass, policyFor, shop, ticket } from "./runner-support.ts";

// Process tests run real commands and servers.
setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

test("the Run after a red result finds its files and is told what the check refused", async () => {
  const h = await Harness.start();
  const seen = join(h.dir, "seen.txt");
  const prompt = join(h.dir, "prompt.txt");
  const start = join(h.dir, "start.txt");
  // Run 1 adds bad.txt, whose check fails; Run 2 finds bad.txt, records what it was told, removes it.
  const body = [
    `if [ -f bad.txt ]; then git rev-parse HEAD > ${start}; ls > ${seen}; eval "last=\\\${$#}"; printf '%s' "$last" > ${prompt}; rm bad.txt`,
    "else echo wrong > bad.txt; fi",
  ].join("\n");
  const checks = [["sh", "-c", "echo REFUSED-BAD-FILE; test ! -f bad.txt"]];
  await shop(h, agent(h.dir, "agent-keep", body), checks);
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("ended; the Ticket is in ready");
  expect(existsSync(seen)).toBe(false);
  const [code2, out2] = await pass(h);
  expect(code2).toBe(EXIT_OK);
  expect(out2).toContain("ended; the Ticket is in review");
  // c14: the file of the first Run is in the folder of the second.
  expect(readFileSync(seen, "utf8").split("\n")).toContain("bad.txt");
  const told = readFileSync(prompt, "utf8");
  // c15: the hand-off had the first Run's result as `previous`: the folder starts at its head,
  // and the prompt (built only when `previous` is an object) says the result is in the folder.
  const began = readFileSync(start, "utf8").trim();
  // startCommit takes the start from `previous.head_sha` and fetches `previous.ref` of the
  // first Run's kept result; a wrong ref or head would fail the fetch or start elsewhere.
  const runs = (await ticket(h)).runs as Json[];
  const firstRun = runs.find((r) => r.head_sha === began);
  expect(firstRun).toBeDefined();
  expect(runs.filter((r) => r.head_sha === began).length).toBe(1);
  expect(String(firstRun?.ref).length).toBeGreaterThan(0);
  // The folder was cut at the first Run's head, not at the base.
  const base = String(((await ticket(h)).runs as Json[])[0]?.base ?? "");
  if (base !== "") expect(began).not.toBe(base);
  expect(told).toContain("That result is in this folder");
  expect(told).not.toContain("was not kept");
  // c16: the failed check's output of Run 1.
  expect(told).toContain("REFUSED-BAD-FILE");
  const t = await ticket(h);
  expect((t.runs as Json[]).length).toBe(2);
});

test("a result that fails only on formatting ends green after one agent Run", async () => {
  const h = await Harness.start();
  const log = join(h.dir, "agent-runs.log");
  const body = `echo run >> ${log}; echo bad > fmt.txt`;
  await shop(h, agent(h.dir, "agent-fmt", body), [["sh", "-c", 'test "$(cat fmt.txt)" = good']]);
  policyFor(h, "builder", join(h.dir, "agent-fmt"), {
    format_fix: { web: ["sh", "-c", "echo good > fmt.txt"] },
  });
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("ended; the Ticket is in review");
  const t = await ticket(h);
  // c19, c20: in review after exactly one Run, started once.
  expect(t.state).toBe("review");
  expect((t.runs as Json[]).length).toBe(1);
  expect(readFileSync(log, "utf8").trim().split("\n").length).toBe(1);
  const facts = ((t.runs as Json[])[0] as Json).facts as Json;
  // c17: green checks. c18: the fact of the fix.
  expect((facts.checks as Json[]).every((c) => c.exit === 0)).toBe(true);
  expect(facts.format_fix).toBeDefined();
});
