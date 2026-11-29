/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A new project's intake (src/worker/intakes.ts): the machine's owner asks
// it, the machine takes it once and answers under the take's claim, the
// owner reads the answer; no one else asks, reads, takes or answers it, and
// a take that ran out of time answers nothing once it is taken again.

import { expect, test } from "bun:test";
import {
  INTAKE_RUN_MS,
  KEYED_MACHINES_MAX,
  KEYS_PER_MACHINE,
  noteKey,
  tookWith,
} from "../src/worker/intakes.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { expectError, testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";

const intakes = (id: string, rest = "") => `/v1/me/workers/${id}/intakes${rest}`;
const TAKE = "/v1/worker/intakes/take";
const put = (id: unknown) => `/v1/worker/intakes/${String(id)}`;

const answer = {
  ok: true,
  answer: {
    name: "Shop",
    description: "A small web shop.",
    base: "main",
    note: null,
  },
};

test("the owner asks, the machine takes it once and answers, the owner reads it", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 61);
  const machine = await sessionOf(s, m);
  // Nothing asked: nothing to take.
  expect((await call(s, "POST", TAKE, machine, {})).status).toBe(204);
  const r = await call(s, "POST", intakes(m.id), owner, { source: " https://github.com/a/shop " });
  expect(r.status).toBe(201);
  const made = (await r.json()) as Json;
  expect([made.state, made.source, made.result]).toEqual([
    "waiting",
    "https://github.com/a/shop",
    null,
  ]);
  const taken = await ok(call(s, "POST", TAKE, machine, {}));
  expect([taken.id, taken.source]).toEqual([made.id, "https://github.com/a/shop"]);
  expect(typeof taken.claim).toBe("string");
  // Taken once.
  expect((await call(s, "POST", TAKE, machine, {})).status).toBe(204);
  const running = await ok(call(s, "GET", intakes(m.id, `/${made.id}`), owner));
  expect(running.state).toBe("running");
  // Not under its claim: refused.
  await expectError(
    await call(s, "PUT", put(made.id), machine, { claim: "other", result: answer }),
    409,
    "work.stale",
  );
  const done = await ok(
    call(s, "PUT", put(made.id), machine, { claim: taken.claim, result: answer }),
  );
  expect(done.state).toBe("done");
  const read = await ok(call(s, "GET", intakes(m.id, `/${made.id}`), owner));
  expect(read.result).toEqual(answer);
  // Sent again under its claim (a reply lost on the way): as it was, never another answer.
  const failed = { ok: false, why: "late" };
  const again = await ok(
    call(s, "PUT", put(made.id), machine, { claim: taken.claim, result: failed }),
  );
  expect(again.result).toEqual(answer);
});

test("a take that ran out of time is taken again; only the newest take answers", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 65);
  const machine = await sessionOf(s, m);
  const made = await ok(call(s, "POST", intakes(m.id), owner, { source: "/srv/shop" }));
  const first = await ok(call(s, "POST", TAKE, machine, {}));
  s.clock.advance(INTAKE_RUN_MS + 1000);
  const again = await sessionOf(s, m);
  const second = await ok(call(s, "POST", TAKE, again, {}));
  expect(second.id).toBe(made.id);
  expect(second.claim).not.toBe(first.claim);
  await expectError(
    await call(s, "PUT", put(made.id), again, { claim: first.claim, result: answer }),
    409,
    "work.stale",
  );
  await ok(call(s, "PUT", put(made.id), again, { claim: second.claim, result: answer }));
});

test("a take sent again under its key (its reply lost) gets the same claim", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 67);
  const machine = await sessionOf(s, m);
  const made = await ok(call(s, "POST", intakes(m.id), owner, { source: "/srv/shop" }));
  const first = await ok(call(s, "POST", TAKE, machine, { key: "k1" }));
  const again = await ok(call(s, "POST", TAKE, machine, { key: "k1" }));
  expect([again.id, again.claim]).toEqual([made.id, first.claim]);
  // Another key: nothing more to take (and an empty poll keeps no key).
  expect((await call(s, "POST", TAKE, machine, { key: "k2" })).status).toBe(204);
  // Answered: the same key sent late takes nothing, even with another intake waiting.
  await ok(call(s, "PUT", put(made.id), machine, { claim: first.claim, result: answer }));
  await ok(call(s, "POST", intakes(m.id), owner, { source: "/srv/other" }));
  expect((await call(s, "POST", TAKE, machine, { key: "k1" })).status).toBe(204);
  // A take with no body at all still works.
  expect((await call(s, "POST", TAKE, machine)).status).toBe(200);
  // So does an empty JSON body (Content-Length 0): a take without a key.
  await ok(call(s, "POST", intakes(m.id), owner, { source: "/srv/third" }));
  const emptyJson = await s.send(TAKE, {
    method: "POST",
    headers: {
      "Hmu-Version": "1",
      authorization: `Bearer ${machine}`,
      "content-type": "application/json",
      "content-length": "0",
    },
  });
  expect(emptyJson.status).toBe(200);
});

test("the take keys: per machine and bounded, another machine's takes never push one out", () => {
  const s = testServer();
  const st = s.state;
  noteKey(st, "A", "a0");
  // Many takes of machine B: A's key stays.
  for (let i = 0; i < KEYS_PER_MACHINE * 2; i++) noteKey(st, "B", `b${i}`);
  expect(tookWith(st, "A", "a0")).toBe(true);
  // B keeps only its newest.
  expect(tookWith(st, "B", "b0")).toBe(false);
  expect(tookWith(st, `B`, `b${KEYS_PER_MACHINE * 2 - 1}`)).toBe(true);
  // A look keeps nothing, and the machines kept are bounded (the quietest go first).
  expect(tookWith(st, "nobody", "k")).toBe(false);
  for (let i = 0; i < KEYED_MACHINES_MAX; i++) noteKey(st, `m${i}`, "k");
  expect(tookWith(st, "A", "a0")).toBe(false);
  expect(tookWith(st, `m${KEYED_MACHINES_MAX - 1}`, "k")).toBe(true);
});

test("a take handed back (its worker stopped) is taken again at once", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 66);
  const machine = await sessionOf(s, m);
  const made = await ok(call(s, "POST", intakes(m.id), owner, { source: "/srv/shop" }));
  const first = await ok(call(s, "POST", TAKE, machine, {}));
  // Another claim hands nothing back.
  await ok(call(s, "POST", `${put(made.id)}/release`, machine, { claim: "other" }));
  expect((await call(s, "POST", TAKE, machine, {})).status).toBe(204);
  const back = await ok(
    call(s, "POST", `${put(made.id)}/release`, machine, { claim: first.claim }),
  );
  expect(back.state).toBe("waiting");
  const second = await ok(call(s, "POST", TAKE, machine, {}));
  expect(second.id).toBe(made.id);
  // The handed-back claim answers nothing.
  await expectError(
    await call(s, "PUT", put(made.id), machine, { claim: first.claim, result: answer }),
    409,
    "work.stale",
  );
});

test("a failure is an answer too; a malformed answer or source is refused", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 62);
  const machine = await sessionOf(s, m);
  for (const source of [
    "",
    "   ",
    "a\nb",
    "x".repeat(501),
    // A password or token in the address.
    "https://bob:s3cret@github.com/a/shop.git",
    "https://ghp_token@github.com/a/shop.git",
    "https://github.com/a/shop.git?access_token=x",
    "https://github.com/a/shop.git#frag",
  ])
    expect((await call(s, "POST", intakes(m.id), owner, { source })).status).toBe(400);
  const made = await ok(call(s, "POST", intakes(m.id), owner, { source: "/srv/shop" }));
  const { claim } = await ok(call(s, "POST", TAKE, machine, {}));
  // A name too long: refused.
  const bad = { ok: true, answer: { ...answer.answer, name: "n".repeat(65) } };
  expect((await call(s, "PUT", put(made.id), machine, { claim, result: bad })).status).toBe(400);
  const failed = { ok: false, why: "The repository could not be read: no such folder." };
  await ok(call(s, "PUT", put(made.id), machine, { claim, result: failed }));
  const read = await ok(call(s, "GET", intakes(m.id, `/${made.id}`), owner));
  expect(read.result).toEqual(failed);
  // A machine of an earlier version still sends an author: taken, and dropped (an intake has none).
  const older = await ok(call(s, "POST", intakes(m.id), owner, { source: "/srv/older" }));
  const took = await ok(call(s, "POST", TAKE, machine, {}));
  const authored = {
    ok: true,
    answer: { ...answer.answer, author: { name: "A", email: "a@b.c" } },
  };
  await ok(call(s, "PUT", put(older.id), machine, { claim: took.claim, result: authored }));
  const kept = await ok(call(s, "GET", intakes(m.id, `/${older.id}`), owner));
  expect(kept.result).toEqual(answer);
});

test("another account neither asks nor reads; another machine neither takes nor answers", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [other] = login(s, "other");
  const m = await machineOf(s, owner, 63);
  const theirs = await machineOf(s, other, 64);
  const machine = await sessionOf(s, m);
  const stranger = await sessionOf(s, theirs);
  expect((await call(s, "POST", intakes(m.id), other, { source: "/srv/x" })).status).toBe(403);
  const made = await ok(call(s, "POST", intakes(m.id), owner, { source: "/srv/x" }));
  expect((await call(s, "GET", intakes(m.id, `/${made.id}`), other)).status).toBe(403);
  // Their machine has nothing to take, and cannot answer this one.
  expect((await call(s, "POST", TAKE, stranger, {})).status).toBe(204);
  const { claim } = await ok(call(s, "POST", TAKE, machine, {}));
  expect((await call(s, "PUT", put(made.id), stranger, { claim, result: answer })).status).toBe(
    404,
  );
});
