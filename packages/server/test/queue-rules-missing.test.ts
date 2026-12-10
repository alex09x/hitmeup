/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue's note on the knowledge-base entries of the project's rules it could not
// fetch is kept with the outcome it records: in the facts of a landing
// intent and of a refusal, even when the checks printed nothing.

import { expect, test } from "bun:test";
import { RULES_KEY_MAX, RULES_KEYS_MAX, RULES_MISSING_MAX } from "@hitmeup/proto";
import { read } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { Action, wireAction } from "../src/routes/work-queue-step.ts";
import { accepted, intent, queueDevice, step, take } from "./queue.ts";
import { allowed, ready, runner } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

const NOTE =
  "Knowledge-base entries named by the project's rules that are missing from this Run:\n- gone: kb get exited with status 1: entry gone does not exist";

/** The facts the Queue kept with entry `id`. */
const factsOf = (t: Awaited<ReturnType<typeof team>>, id: unknown) =>
  read(getProjectDb(t.srv.state.projects, t.pid), (c) => {
    const row = c.query("SELECT checks FROM work_queue WHERE id=?1").get(Number(id)) as {
      checks: string | null;
    } | null;
    return row?.checks === null || row?.checks === undefined
      ? null
      : (JSON.parse(row.checks) as Json);
  });

test("a landing intent keeps the note on missing entries with its facts", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, a, "one"))).entry as Json;
  const v = await ok(step(t, a, q, "intent", { ...intent("a", "b", 0), rules_missing: NOTE }));
  expect(v.phase).toBe("landing");
  const f = factsOf(t, q.id);
  expect(f?.rules_missing).toBe(NOTE);
  expect((f?.checks as unknown[]).length).toBe(1);
});

test("32 missing keys of 128 characters each are stored whole, one reason each", async () => {
  const keys = Array.from({ length: RULES_KEYS_MAX }, (_, i) =>
    `long-${String(i).padStart(2, "0")}-`.padEnd(RULES_KEY_MAX, "a"),
  );
  const note =
    `Knowledge-base entries named by the project's rules that are missing from this Run:\n${keys
      .map((k) => `- ${k}: ${"y".repeat(300)}\n`)
      .join("")}`.trimEnd();
  expect([...note].length).toBeGreaterThan(4000);
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, a, "one"))).entry as Json;
  await ok(step(t, a, q, "intent", { ...intent("a", "b", 0), rules_missing: note }));
  const kept = String(factsOf(t, q.id)?.rules_missing);
  expect(kept).toBe(note);
  for (const k of keys) expect(kept).toMatch(new RegExp(`- ${k}: y+`));
  // Over the limit the step is refused, not cut: no key is lost silently.
  expect(() =>
    Action.parse({ action: "red", why: "no", rules_missing: "x".repeat(RULES_MISSING_MAX + 1) }),
  ).toThrow(`The note on missing knowledge-base entries is up to ${RULES_MISSING_MAX} characters.`);
});

test("a refusal with no failed check keeps the note too", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, a, "one"))).entry as Json;
  const red = { action: "red", why: "The candidate conflicts with the base.", rules_missing: NOTE };
  expect((await ok(step(t, a, q, "red", red))).state).toBe("ready");
  expect(factsOf(t, q.id)?.rules_missing).toBe(NOTE);
});

test("the note is in the retry digest only when there is one", () => {
  const plain = Action.parse({ action: "red", why: "no" });
  expect("rules_missing" in wireAction(plain)).toBe(false);
  const noted = Action.parse({
    action: "recheck",
    old: "a",
    head: "b",
    checks: [],
    rules_missing: NOTE,
  });
  expect(wireAction(noted).rules_missing).toBe(NOTE);
  const blank = Action.parse({
    action: "intent",
    old: "a",
    head: "b",
    checks: [],
    rules_missing: " ",
  });
  expect("rules_missing" in wireAction(blank)).toBe(false);
});
