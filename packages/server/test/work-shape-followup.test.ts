/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What follows a shaping claim on the board (hitmeup-server
// tests/work_queue/shape_followup.rs).

import { expect, test } from "bun:test";
import { challenge, grant, signedFor } from "./agent.ts";
import { get, post, reqMove, send, site, thread } from "./board.ts";
import { allowed, tokenOf, webProfile } from "./runs.ts";
import { ask, coordinator, coordinatorDevice, finish, report } from "./shape.ts";
import { expectError, post as postAnon, testServer } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

test("the board checks the same profile binding as the shape run", async () => {
  const t = await team();
  await site(t);
  const profile = await webProfile(t);
  const c = await coordinator(t, "planner", 8);
  const labels = { tool: "pi", model: "shape-a" };
  const h = await ok(
    post(t, c, "/shape-runs/claim", {
      key: "shape-source",
      machine: "mac",
      allowed: allowed(profile),
      provider: labels,
    }),
  );
  expect(typeof (h.run as Json).id).toBe("string");
  const r = await get(t, t.alex, "/requests/site");
  expect(((r.shape_runs as Json[])[0] as Json).provider).toEqual(labels);
  expect(((r.log as Json[]).at(-1) as Json).run_id).toBe((h.run as Json).id);
  const first = async () => ((await get(t, t.alex, "/board")).requests as Json[])[0] as Json;
  expect((await first()).shape_running).toBe(true);
  await ok(send(t, "PUT", t.alex, "/profiles/web", { repo: "web", checks: [["true"], ["true"]] }));
  expect((await first()).shape_running).toBe(false);
});

test("the board tells a work seat from a coordinator for that place", async () => {
  const t = await team();
  await webProfile(t);
  await coordinatorDevice(t, "planner", 1);
  const manual = await ok(
    post(t, t.dave, "/requests", { chat: "#all", title: "Manual", code: "manual" }),
  );
  expect(manual.coordinator).toBe(false);
  const before = await get(t, t.dave, "/board");
  expect(before.places).toEqual(["all"]);
  expect(before.planner_places as string[]).toContain("ops");
  expect(before.planner_places as string[]).not.toContain("all");
  expect(before.work_group_hints as string[]).toContain("ops");
  expect(((before.requests as Json[])[0] as Json).coordinator).toBe(false);
  await t.join("ops", "dave", "member");
  const after = await get(t, t.dave, "/board");
  expect(after.places as string[]).toContain("ops");
  const planned = await ok(
    post(t, t.dave, "/requests", { chat: "#ops", title: "Plan this", code: "planned" }),
  );
  expect(planned.coordinator).toBe(true);
});

test("a replay checks the read scope of the current session", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const d = await coordinatorDevice(t, "planner", 1);
  const full = await tokenOf(t, d);
  const q = await ok(ask(t, full, "same", list));
  expect((q.request as Json).code).toBe("site");
  const [nonce, expires] = await challenge(t.srv, d);
  const proof = signedFor(d, nonce, expires, null, { op: "open", scope: ["post:#ops"] });
  const s = await ok(postAnon(t.srv, "/v1/agent-auth/session", proof));
  await expectError(await ask(t, String(s.token), "same", list), 404, "address.not_found");
});

test("a coordinator's presence needs a configuration and posting rights", async () => {
  const t = await team();
  const token = await coordinator(t, "planner", 1);
  expect((await site(t)).coordinator).toBe(false);
  const list = allowed(await webProfile(t));
  expect((await get(t, t.alex, "/requests/site")).coordinator).toBe(true);
  await grant(t, "planner", ["dm"]);
  expect((await get(t, t.alex, "/requests/site")).coordinator).toBe(false);
  expect((await ok(ask(t, token, "no-post", list))).run).toBeNull();
});

test("a manual shaping move is claimable and a long question is kept", async () => {
  const max = 150;
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, bodyChars: max };
  const t = await team(srv);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  expect((await site(t)).coordinator).toBe(true);
  await ok(reqMove(t, t.alex, "site", "shaping"));
  const q = await ok(ask(t, c, "shape", list));
  expect((q.request as Json).code).toBe("site");
  const text = "A".repeat(240);
  await ok(
    finish(
      t,
      c,
      q,
      "long",
      report({
        kind: "questions",
        questions: [{ text, options: ["Use A", "Use B"], recommended: 1 }],
      }),
    ),
  );
  const shown = await get(t, t.alex, "/requests/site");
  expect((((shown.shape as Json).questions as Json[])[0] as Json).text).toBe(text);
  const line =
    (await thread(t, t.alex, shown.thread_id)).find((s) => s.includes("request show site")) ?? "";
  expect(line.includes("…") && [...line].length <= max).toBe(true);
});

test("a blocker ended by its request or by supersede leaves a line across requests", async () => {
  const t = await team();
  await webProfile(t);
  for (const op of ["cancelled", "superseded"]) {
    const from = op === "cancelled" ? "first" : "second";
    const to = op === "cancelled" ? "needsfirst" : "needssecond";
    for (const code of [from, to]) {
      await ok(post(t, t.alex, "/requests", { chat: "#ops", title: code, code }));
      await ok(reqMove(t, t.alex, code, "shaping"));
    }
    const b = await ok(post(t, t.alex, `/requests/${from}/tickets`, { title: "Blocker" }));
    const readyRequest = await get(t, t.alex, `/requests/${to}`);
    await ok(
      send(t, "PUT", t.alex, `/requests/${to}/spec`, { if_rev: readyRequest.rev, spec: "A spec." }),
    );
    await ok(reqMove(t, t.alex, to, "building"));
    // Made in a building Request with no blocker: Ready at once.
    const ready = await ok(post(t, t.alex, `/requests/${to}/tickets`, { title: "Dependent" }));
    expect(ready.state).toBe("ready");
    const path = `/requests/${to}/tickets/1`;
    const note = "Keep the current release note.";
    const backlog = await ok(
      post(t, t.alex, `${path}/move`, { to: "backlog", if_rev: ready.rev, note }),
    );
    const waiting = await ok(
      send(t, "PATCH", t.alex, path, { if_rev: backlog.rev, blocked_by: [`${from}#1`] }),
    );
    if (op === "cancelled") await ok(reqMove(t, t.alex, from, "cancelled"));
    else await ok(post(t, t.alex, `/requests/${from}/tickets/1/move`, { to: op, if_rev: b.rev }));
    const got = await get(t, t.alex, path);
    expect([got.state, got.waits, got.note]).toEqual(["backlog", "person", note]);
    expect(String(got.wait_reason)).toContain(`${from}#1 was ${op}`);
    expect(got.rev).toBe(Number(waiting.rev) + 1);
    expect(
      (await thread(t, t.alex, got.thread_id)).some((s) => s.includes(`${from}#1 was ${op}`)),
    ).toBe(true);
    const edited = await ok(send(t, "PATCH", t.alex, path, { if_rev: got.rev, blocked_by: [] }));
    expect([edited.waits, edited.wait_reason, edited.note]).toEqual([null, null, note]);
  }
});
