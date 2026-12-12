/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Request whose question round is used: the real server's hand-off says the
// Coordinator may not ask, the prompt says so, a Coordinator that asks anyway
// is refused (shape_failed with the reason), and the next attempt's assignment
// carries that refusal as one not to repeat.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NO_QUESTIONS } from "../src/runner-shape.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, policyFor, shopRepo } from "./runner-support.ts";

// Process tests run real commands and servers.
setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const S = ["-p", "shop"];
const QUESTION =
  '{"kind":"questions","questions":[{"text":"Which page?","options":["A","B"],"recommended":1}]}';

const request = async (h: Harness) =>
  JSON.parse(await ok(h, [...S, "--json", "request", "show", "site"])) as Json;

/** The prompt that attempt `n` of the Coordinator was given. */
const promptOf = (h: Harness, n: number) => {
  const file = join(h.dir, `prompt-${n}.txt`);
  expect(existsSync(file)).toBe(true);
  return readFileSync(file, "utf8");
};

test("a Coordinator that asks after the round is used is refused, and its next attempt is told not to repeat it", async () => {
  const h = await Harness.start();
  await shopRepo(h, agent(h.dir, "build-none", "exit 12"), [["true"]]);
  // Every attempt keeps its prompt in the next free file, then asks a question.
  const planner = agent(
    h.dir,
    "shape-asks",
    `n=1
while [ -e '${h.dir}/prompt-'$n'.txt' ]; do n=$((n+1)); done
printf '%s' "$1" > '${h.dir}/prompt-'$n'.txt'
printf '%s' '${QUESTION}' > "$HMU_SHAPE_RESULT"`,
  );
  await ok(h, [...S, "agent", "new", "planner", "--roles", "coordinator"]);
  await ok(h, ["agent", "enroll", "shop/planner"]);
  await ok(h, [...S, "group", "add", "dev", "planner"]);
  const key = JSON.parse(
    readFileSync(join(h.configDir(), "agents", "shop", "planner.json"), "utf8"),
  ) as Json;
  await ok(h, [
    ...S,
    ...["runner", "allow", "planner", "--device", String(key.device_id), "--family", "plan"],
  ]);
  policyFor(h, "planner", planner);
  for (const what of ["repo", "profile"])
    await ok(h, ["--as", "shop/planner", "runner", "trust", what, "web", "--yes"]);
  await ok(h, [...S, "request", "new", "#dev", "Add a page.", "--code", "site"]);
  const shape = async () => {
    await h.run(["--as", "shop/planner", "runner", "--shape", "--once"], h.vars);
    h.out.take();
  };

  // Attempt 1: no round yet, so the questions are allowed and taken.
  await shape();
  const asked = await request(h);
  expect((asked.shape as Json).status).toBe("questions");
  expect(promptOf(h, 1)).toContain('"kind":"questions"');
  await ok(h, [
    ...S,
    ...["request", "answer", "site", "--round", "1", "--if-rev", String(asked.rev), "1a"],
  ]);

  // Attempt 2: the round is used. The prompt has no questions form; the questions result is refused.
  await shape();
  const second = promptOf(h, 2);
  expect(second).not.toContain('"kind":"questions"');
  expect(second).toContain("No questions are possible");
  expect(second).not.toContain("Your last attempt was refused");
  const refused = await request(h);
  expect((refused.shape as Json).status).toBe("ready");
  expect(JSON.stringify(refused)).toContain(NO_QUESTIONS);

  // Attempt 3: the assignment says the last attempt was refused, with that text, and not to repeat it.
  await shape();
  const third = promptOf(h, 3);
  expect(third).toContain("Your last attempt was refused:");
  expect(third).toContain(NO_QUESTIONS);
  expect(third).toContain("do not repeat it");
  expect(third).not.toContain('"kind":"questions"');
});
