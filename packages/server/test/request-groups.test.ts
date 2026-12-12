/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups of Requests over HTTP: the decision that makes them, their
// listing with Requests, reasons and state, a Request moved or taken out,
// the maximum size, the approval setting, groups in work, and who may change
// any of it.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { send } from "./board.ts";
import { coordinator } from "./shape.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const GROUPS = "/v1/projects/shop/request-groups";

/** A team with Requests `a`..`e` in #ops; returns their codes. */
async function stand() {
  const t = await team();
  const codes: string[] = [];
  for (const title of ["alpha", "bravo", "charlie", "delta", "echo"]) {
    const r = await ok(
      call(t.srv, "POST", "/v1/projects/shop/requests", t.alex, {
        chat: "#ops",
        title,
        text: `The ${title} wish.`,
      }),
    );
    codes.push(r.code as string);
  }
  return { t, codes };
}

const list = async (t: Team, who = t.alex) =>
  (await ok(call(t.srv, "GET", GROUPS, who))).items as Json[];
const decide = (t: Team, who: string, groups: unknown, batch?: string) =>
  call(t.srv, "POST", GROUPS, who, batch === undefined ? { groups } : { batch, groups });
const setting = (t: Team, key: string, value: unknown) =>
  ok(call(t.srv, "PUT", `/v1/projects/shop/settings/${key}`, t.alex, { value }));
const move = (t: Team, who: string, request: string, body: unknown) =>
  send(t, "POST", who, `/requests/${request}/group/move`, body);
const takeOut = (t: Team, who: string, request: string, body: unknown = {}) =>
  send(t, "POST", who, `/requests/${request}/group/take-out`, body);
const requestsOf = (g?: Json) => ((g?.requests ?? []) as Json[]).map((r) => r.code);

test("a project member cannot merge Request groups, and the lead agent can", async () => {
  const {
    t,
    codes: [a, b],
  } = await stand();
  await ok(
    decide(t, t.alex, [
      { requests: [a], reason: "First." },
      { requests: [b], reason: "Second." },
    ]),
  );
  const path = `${GROUPS}/g2/merge`;
  const before = await list(t);
  await expectError(await call(t.srv, "POST", path, t.bob, { to: "g1" }), 403, "scope.forbidden");
  expect(await list(t)).toEqual(before);
  const lead = await coordinator(t, "lead", 27);
  const result = await ok(call(t.srv, "POST", path, lead, { to: "g1" }));
  expect(result).toMatchObject({
    status: "merged",
    source: { code: "g2", state: "done", requests: [] },
  });
  expect(requestsOf(result.target as Json)).toEqual([a, b]);
});

test("a decision makes groups, and the API returns them with Requests, reasons and state", async () => {
  const { t, codes } = await stand();
  const [a, b, c, d] = codes as [string, string, string, string];
  const r = await decide(t, t.alex, [
    { requests: [a, b], reason: "Both change the landing page." },
    { requests: [c], reason: "Alone: touches billing." },
  ]);
  expect(r.status).toBe(201);
  const made = (await ok(Promise.resolve(r))).items as Json[];
  expect(made.map((g) => [g.code, g.state, g.reason])).toEqual([
    ["g1", "approved", "Both change the landing page."],
    ["g2", "approved", "Alone: touches billing."],
  ]);
  const all = await list(t);
  expect(all.map((g) => requestsOf(g))).toEqual([[a, b], [c]]);
  expect(((all[0]?.requests as Json[])[0] as Json).reason).toBe("Both change the landing page.");
  const one = await ok(call(t.srv, "GET", `${GROUPS}/g1`, t.bob));
  expect(one).toMatchObject({ code: "g1", state: "approved", rev: 1 });
  expect(requestsOf(one)).toEqual([a, b]);
  await expectError(await call(t.srv, "GET", `${GROUPS}/g9`, t.bob), 404, "address.not_found");
  // A Request belongs to at most one group.
  await expectError(
    await decide(t, t.alex, [{ requests: [a, d], reason: "again" }]),
    422,
    "work.move_refused",
  );
  expect(await list(t)).toHaveLength(2);
});

test("a decision is checked: reasons, names, batch and the body", async () => {
  const { t, codes } = await stand();
  const [a] = codes as [string];
  await expectError(await decide(t, t.alex, []), 400, "request.invalid");
  await expectError(
    await decide(t, t.alex, [{ requests: [], reason: "x" }]),
    400,
    "request.invalid",
  );
  await expectError(
    await decide(t, t.alex, [{ requests: [a], reason: " " }]),
    400,
    "request.invalid",
  );
  await expectError(
    await decide(t, t.alex, [{ requests: ["nothing"], reason: "x" }]),
    422,
    "work.move_refused",
  );
  await expectError(
    await decide(t, t.alex, [{ requests: [a], reason: "x" }], "no-such-batch"),
    422,
    "work.move_refused",
  );
  expect(await list(t)).toEqual([]);
});

test("a group larger than the effective maximum is refused, whether made or grown", async () => {
  const { t, codes } = await stand();
  const [a, b, c] = codes as [string, string, string];
  await setting(t, "group_max_issues", 2);
  await expectError(
    await decide(t, t.alex, [{ requests: [a, b, c], reason: "three" }]),
    422,
    "work.move_refused",
  );
  await ok(
    decide(t, t.alex, [
      { requests: [a, b], reason: "pair" },
      { requests: [c], reason: "one" },
    ]),
  );
  const r = await move(t, t.alex, c, { to: "g1" });
  const refused = await expectError(r, 422, "work.move_refused");
  expect(refused.error.message as string).toContain("at most 2");
  expect(requestsOf((await list(t))[0])).toEqual([a, b]);
  // The maximum reads the project's effective value: a global change reaches it.
  await ok(call(t.srv, "DELETE", "/v1/projects/shop/settings/group_max_issues", t.alex));
  expect(requestsOf(await ok(move(t, t.alex, c, { to: "g1" })))).toEqual([a, b, c]);
});

test("a Request moves to another group or out into a new one while the groups are not in work", async () => {
  const { t, codes } = await stand();
  const [a, b, c] = codes as [string, string, string];
  await ok(
    decide(t, t.alex, [
      { requests: [a, b], reason: "pair" },
      { requests: [c], reason: "one" },
    ]),
  );
  const g2 = await ok(move(t, t.alex, b, { to: "g2", reason: "It belongs with the third." }));
  expect(requestsOf(g2)).toEqual([c, b]);
  expect(((g2.requests as Json[])[1] as Json).reason).toBe("It belongs with the third.");
  // A stale revision is refused and changes nothing.
  await expectError(await move(t, t.alex, a, { to: "g2", if_rev: 1 }), 409, "work.stale");
  const out = await ok(takeOut(t, t.alex, c, { reason: "Needs its own release." }));
  expect(out).toMatchObject({ code: "g3", state: "approved", reason: "Needs its own release." });
  expect(requestsOf(out)).toEqual([c]);
  expect((await list(t)).map(requestsOf)).toEqual([[a], [b], [c]]);
  // Alone in a group already: nothing to take out.
  await expectError(await takeOut(t, t.alex, a), 422, "work.move_refused");
  // Moving the last Request away removes its group.
  await ok(move(t, t.alex, a, { to: "g2" }));
  expect((await list(t)).map((g) => g.code)).toEqual(["g2", "g3"]);
});

test("a working group accepts incoming Requests and review closes intake", async () => {
  const { t, codes } = await stand();
  const [a, b, c, d, e] = codes as [string, string, string, string, string];
  await ok(
    decide(t, t.alex, [
      { requests: [a, b], reason: "pair" },
      { requests: [c], reason: "one" },
    ]),
  );
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) => c.run("UPDATE request_groups SET state='working' WHERE code='g1'"));
  for (const r of [await move(t, t.alex, a, { to: "g2" }), await takeOut(t, t.alex, a)]) {
    const refused = await expectError(r, 422, "work.move_refused");
    expect(refused.error.message as string).toContain("Group g1 is in work (working)");
  }
  const joined = await ok(move(t, t.alex, d, { to: "g1", reason: "Fits the pair." }));
  expect(requestsOf(joined)).toEqual([a, b, d]);
  expect((joined.requests as Json[])[2]?.reason).toBe("Fits the pair.");

  write(db, (c) => c.run("UPDATE request_groups SET state='group_review' WHERE code='g1'"));
  for (const r of [
    await move(t, t.alex, c, { to: "g1" }),
    await move(t, t.alex, e, { to: "g1" }),
  ]) {
    const refused = await expectError(r, 422, "work.move_refused");
    expect(refused.error.message as string).toMatch(/Group g1 .*group_review/);
  }
  expect((await list(t)).map(requestsOf)).toEqual([[a, b, d], [c]]);
});

test("with approval required a proposed group waits for a person; otherwise it is approved on creation", async () => {
  const { t, codes } = await stand();
  const [a, b, c] = codes as [string, string, string];
  await ok(decide(t, t.alex, [{ requests: [a], reason: "plain" }]));
  expect((await list(t))[0]?.state).toBe("approved");
  await setting(t, "groups_need_approval", true);
  const made = (await ok(decide(t, t.alex, [{ requests: [b, c], reason: "pair" }])))
    .items as Json[];
  expect(made[0]).toMatchObject({ code: "g2", state: "proposed", approved_by: null });
  // A group taken out is proposed too.
  expect((await ok(takeOut(t, t.alex, c))).state).toBe("proposed");
  // Approving an approved group is refused; so is approving as a non-admin.
  await expectError(
    await call(t.srv, "POST", `${GROUPS}/g1/approve`, t.alex, {}),
    422,
    "work.move_refused",
  );
  await expectError(
    await call(t.srv, "POST", `${GROUPS}/g2/approve`, t.bob, {}),
    403,
    "scope.forbidden",
  );
  expect((await list(t))[1]?.state).toBe("proposed");
  await expectError(
    await call(t.srv, "POST", `${GROUPS}/g2/approve`, t.alex, { if_rev: 9 }),
    409,
    "work.stale",
  );
  const done = await ok(call(t.srv, "POST", `${GROUPS}/g2/approve`, t.alex, {}));
  expect(done).toMatchObject({ code: "g2", state: "approved" });
  expect(done.approved_by).toBeTruthy();
});

test("only a person who owns or administers the project changes groups; members read them", async () => {
  const { t, codes } = await stand();
  const [a, b, c] = codes as [string, string, string];
  await ok(decide(t, t.alex, [{ requests: [a, b], reason: "pair" }]));
  await expectError(
    await decide(t, t.bob, [{ requests: [c], reason: "x" }]),
    403,
    "scope.forbidden",
  );
  await expectError(await move(t, t.bob, c, { to: "g1" }), 403, "scope.forbidden");
  await expectError(await takeOut(t, t.bob, b), 403, "scope.forbidden");
  await expectError(
    await call(t.srv, "POST", `${GROUPS}/g1/approve`, t.bob, {}),
    403,
    "scope.forbidden",
  );
  expect((await list(t, t.bob)).map(requestsOf)).toEqual([[a, b]]);
  expect((await list(t)).map(requestsOf)).toEqual([[a, b]]);
});
