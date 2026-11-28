/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Delegating a Ticket to a linked project over two real servers
// (hitmeup-server tests/work_queue/delegation.rs, delegation_consent.rs and
// delegation_grants.rs; their ignored "historical linked execution" cases
// wait for the machine-owner consent decision there too). Delivery between
// the servers runs as federation passes, driven by the tests.

import { expect, test } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { CRITERION_MAX } from "@hitmeup/proto/src/shape-limits.ts";
import { isKind } from "@hitmeup/store";
import { activeLink, revokeLink } from "@hitmeup/store/src/project/links.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { workTicketById } from "@hitmeup/store/src/project/work.ts";
import { workOutbound, workPeerMapping } from "@hitmeup/store/src/project/work-delegate.ts";
import { workReceiveDelegation } from "@hitmeup/store/src/project/work-delegate-inbound.ts";
import { workOfferAgain } from "@hitmeup/store/src/project/work-delegate-outbound.ts";
import { fedPass } from "../src/fed/pass.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post, send, thread } from "./board.ts";
import { accept, fedTeam, invite } from "./fed-support.ts";
import { allowed, ready, runner, webProfile } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, type Team } from "./team.ts";

const BASE = "a".repeat(40);

async function linked(): Promise<[Team, Team]> {
  const a = await fedTeam();
  const b = await fedTeam();
  await ok(accept(b, { code: await invite(a, a.alex) }));
  return [a, b];
}

const mapping = (t: Team, peer: string) =>
  ok(send(t, "PUT", t.alex, `/delegations/maps/${peer}/web`, { repo: "web", chat: "#ops" }));

/** Offer site#1 to `peer` (twice: the same id is the same offer). */
async function offer(t: Team, peer: string): Promise<Json> {
  const tkt = await get(t, t.alex, "/requests/site/tickets/1");
  const body = { ticket: "site#1", peer, mapping: "web", base: BASE, if_rev: tkt.rev, id: ulid() };
  const d = await ok(post(t, t.alex, "/delegations", body));
  expect((await ok(post(t, t.alex, "/delegations", body))).id).toBe(d.id);
  return d;
}

/** Run federation passes on every server until `t` lists delegation `id` in `state`. */
async function untilItem(
  teams: readonly Team[],
  t: Team,
  id: unknown,
  state: string,
): Promise<Json> {
  for (let i = 0; i < 40; i++) {
    for (const x of teams) await fedPass(x.srv.state);
    const items = ((await get(t, t.alex, "/delegations")).items ?? []) as Json[];
    const found = items.find((d) => d.id === id && d.state === state);
    if (found !== undefined) return found;
  }
  throw new Error(`Delegation ${String(id)} never reached ${state}.`);
}

const takeContained = (t: Team, who: string, key: string, list: unknown) =>
  ok(post(t, who, "/runs/claim", { key, allowed: list, contained: true }));

const admit = (b: Team, a: Team, id: unknown, generation: number, rev: unknown) =>
  post(b, b.alex, `/delegations/${a.pid}/${String(id)}/admit`, {
    generation,
    if_rev: rev,
    profile: "web",
    single: true,
  });

const stop = (...ts: Team[]) => {
  for (const t of ts) t.srv.stop();
};

test("cancellation frees the origin before the peer is ready", async () => {
  const [a, b] = await linked();
  const la = allowed(await ready(a));
  await webProfile(b);
  await mapping(b, a.pid);
  await mapping(a, b.pid);
  const before = await get(a, a.alex, "/requests/site/tickets/1");
  const d = await offer(a, b.pid);
  await untilItem([a, b], b, d.id, "offered");
  const current = await get(a, a.alex, "/requests/site/tickets/1");
  await ok(post(a, a.alex, "/delegations/cancel", { ticket: "site#1", if_rev: current.rev }));
  const [ab] = await runner(a, "builder", 1);
  expect(((await takeContained(a, ab, "free", la)).run as Json).purpose).toBe("build");
  const db = getProjectDb(a.srv.state.projects, a.pid);
  const link = activeLink(db, b.pid);
  if (link === null) throw new Error("no link");
  const late = workReceiveDelegation(
    db,
    {
      link: link.id,
      id: String(d.id),
      op: 99,
      digest: new TextEncoder().encode("late"),
      generation: 1,
      ticket: String(before.id),
      revision: Number(before.rev),
      mapping: "web",
      base: BASE,
      event: JSON.stringify({ kind: "result", artifact: { head: "b".repeat(40), ref: "old" } }),
      kind: "result",
    },
    null,
    a.srv.clock.nowMs(),
  );
  expect([late.changed, late.outcome]).toEqual([false, "late"]);
  const retired = await untilItem([a, b], b, d.id, "cancelled");
  expect((await get(b, b.alex, `/requests/${String(retired.request)}`)).state).toBe("cancelled");
  stop(a, b);
});

test("relinking never reuses a delegation mapping", async () => {
  const [a, b] = await linked();
  await ready(a);
  await webProfile(b);
  await mapping(a, b.pid);
  await mapping(b, a.pid);
  const t = await get(a, a.alex, "/requests/site/tickets/1");
  const d = await offer(a, b.pid);
  await untilItem([a, b], b, d.id, "offered");
  const db = getProjectDb(a.srv.state.projects, a.pid);
  const link = activeLink(db, b.pid);
  if (link === null) throw new Error("no link");
  revokeLink(db, link.id, a.srv.clock.nowMs());
  expect(workOutbound(db, String(t.id))).toBeNull();
  const bdb = getProjectDb(b.srv.state.projects, b.pid);
  revokeLink(bdb, a.pid, b.srv.clock.nowMs());
  await ok(accept(b, { code: await invite(a, a.alex) }));
  const fresh = activeLink(db, b.pid);
  expect(fresh?.id).not.toBe(link.id);
  expect(workPeerMapping(db, fresh?.id ?? "", "web")).toBeNull();
  expect((await get(a, a.alex, "/requests/site/tickets/1")).state).toBe("ready");
  stop(a, b);
});

test("a legacy containment flag does not authorize a peer build", async () => {
  const [a, b] = await linked();
  await ready(a);
  const list = allowed(await webProfile(b));
  await mapping(a, b.pid);
  await mapping(b, a.pid);
  const o = await offer(a, b.pid);
  const pending = await untilItem([a, b], b, o.id, "offered");
  const [builder] = await runner(b, "builder", 1);
  await ok(admit(b, a, o.id, 1, pending.request_rev));
  const result = await takeContained(b, builder, "replay-old-flag", list);
  expect(result.run).toBeNull();
  expect(String(result.why)).toContain("consent");
  stop(a, b);
});

test("a returned artifact stays unexecuted at the origin", async () => {
  const [a, b] = await linked();
  const list = allowed(await ready(a));
  await webProfile(b);
  await mapping(a, b.pid);
  await mapping(b, a.pid);
  const o = await offer(a, b.pid);
  const id = String(o.id);
  await untilItem([a, b], b, o.id, "offered");
  const db = getProjectDb(a.srv.state.projects, a.pid);
  const t = await get(a, a.alex, "/requests/site/tickets/1");
  const d = workOutbound(db, String(t.id));
  if (d === null) throw new Error("no delegation");
  // A peer may still run an older release: its returned record is applied, the artifact never fetched or run.
  const event = JSON.stringify({
    kind: "result",
    artifact: { head: "b".repeat(40), ref: `refs/heads/hmu/delegation/${id.toLowerCase()}/1/test` },
  });
  const got = workReceiveDelegation(
    db,
    {
      link: d.link_id,
      id,
      op: 123,
      digest: new TextEncoder().encode("fixture"),
      generation: d.generation,
      ticket: d.ticket_id,
      revision: d.ticket_rev,
      mapping: d.mapping,
      base: d.expected_base,
      event,
      kind: "result",
    },
    null,
    a.srv.clock.nowMs(),
  );
  expect(got.changed).toBe(true);
  const [builder] = await runner(a, "builder", 1);
  const answer = await takeContained(a, builder, "verify", list);
  expect(answer.run).toBeNull();
  expect(String(answer.why)).toContain("consent");
  stop(a, b);
});

test("a definite refusal frees the origin and does not make a peer request", async () => {
  const [a, b] = await linked();
  const list = allowed(await ready(a));
  await mapping(a, b.pid);
  const original = await get(a, a.alex, "/requests/site/tickets/1");
  const d = await offer(a, b.pid);
  const refused = await untilItem([a, b], a, d.id, "refused");
  expect(String(refused.reason)).toContain("no repository mapping");
  expect((await get(b, b.alex, "/delegations")).items).toEqual([]);
  const readyT = await get(a, a.alex, "/requests/site/tickets/1");
  expect(readyT.current_refusal).toBe(true);
  const words = await thread(a, a.alex, readyT.thread_id);
  expect(words.some((l: string) => l.includes("no repository mapping"))).toBe(true);
  const [agent] = await runner(a, "builder", 1);
  const db = getProjectDb(a.srv.state.projects, a.pid);
  const link = activeLink(db, b.pid);
  const builder = principalByName(db, "builder");
  const tk = workTicketById(db, String(original.id));
  if (link === null || builder === null || tk === null) throw new Error("fixture");
  let forbidden = false;
  try {
    workOfferAgain(db, tk, link.id, String(d.id), Number(original.rev), "web", BASE, {
      actor: builder.id,
      role: null,
      now: a.srv.clock.nowMs(),
    });
  } catch (e) {
    forbidden = isKind(e, "forbidden");
  }
  expect(forbidden).toBe(true);
  expect(((await takeContained(a, agent, "free", list)).run as Json).purpose).toBe("build");
  const taken = await get(a, a.alex, "/requests/site/tickets/1");
  expect([taken.current_refusal, (taken.delegation as Json).state]).toEqual([false, "refused"]);
  stop(a, b);
});

test("an imported offer cannot be admitted after its local mapping changes", async () => {
  const [a, b] = await linked();
  await ready(a);
  await webProfile(b);
  await mapping(a, b.pid);
  await mapping(b, a.pid);
  const d = await offer(a, b.pid);
  const peer = await untilItem([a, b], b, d.id, "offered");
  const db = getProjectDb(b.srv.state.projects, b.pid);
  const link = activeLink(db, a.pid);
  if (link === null) throw new Error("no link");
  // The same repo stays valid, but this is a different local mapping revision.
  const old = workPeerMapping(db, link.id, "web");
  await ok(post(b, b.alex, "/groups", { name: "elsewhere" }));
  await ok(
    send(b, "PUT", b.alex, `/delegations/maps/${a.pid}/web`, { repo: "web", chat: "#elsewhere" }),
  );
  expect(workPeerMapping(db, link.id, "web")?.rev).toBe((old?.rev ?? 0) + 1);
  const e = await expectError(
    await admit(b, a, d.id, 1, peer.request_rev),
    422,
    "work.move_refused",
  );
  expect(JSON.stringify(e)).toContain("offer again");
  await untilItem([a, b], a, d.id, "refused");
  expect((await get(a, a.alex, "/requests/site/tickets/1")).state).toBe("ready");
  stop(a, b);
});

test("an oversized signed offer leaves the ticket ready for local work", async () => {
  const [a, b] = await linked();
  const list = allowed(await ready(a));
  await mapping(a, b.pid);
  const t = await get(a, a.alex, "/requests/site/tickets/1");
  const wide = "😺";
  const text = await ok(
    send(a, "PATCH", a.alex, "/requests/site/tickets/1", {
      if_rev: t.rev,
      text: wide.repeat(16_000),
    }),
  );
  // Eight of the longest criteria with the longest text: more than one federation request holds.
  const criteria = Array.from({ length: 8 }, () => wide.repeat(CRITERION_MAX));
  const updated = await ok(
    send(a, "PATCH", a.alex, "/requests/site/tickets/1", { if_rev: text.rev, criteria }),
  );
  const body = { ticket: "site#1", peer: b.pid, mapping: "web", base: BASE, if_rev: updated.rev };
  const e = await expectError(
    await post(a, a.alex, "/delegations", body),
    422,
    "work.move_refused",
  );
  expect(JSON.stringify(e)).toContain(`${512 * 1024} bytes`);
  const [agent] = await runner(a, "builder", 1);
  expect(((await takeContained(a, agent, "local", list)).run as Json).purpose).toBe("build");
  stop(a, b);
});

test("cancelling the peer ticket ends the generation on both servers", async () => {
  const [a, b] = await linked();
  const list = allowed(await ready(a));
  await webProfile(b);
  await mapping(a, b.pid);
  await mapping(b, a.pid);
  const d = await offer(a, b.pid);
  const peer = await untilItem([a, b], b, d.id, "offered");
  const request = String(peer.request);
  await ok(admit(b, a, d.id, 1, peer.request_rev));
  const route = `/requests/${request}/tickets/1`;
  const child = await get(b, b.alex, route);
  await ok(post(b, b.alex, `${route}/move`, { to: "cancelled", if_rev: child.rev }));
  expect((await untilItem([a, b], a, d.id, "refused")).reason).toBe(
    "The peer cancelled its Ticket.",
  );
  expect((await untilItem([a, b], b, d.id, "refused")).reason).toBe(
    "The peer cancelled its Ticket.",
  );
  await expectError(
    await post(b, b.alex, `/requests/${request}/tickets`, { title: "Replacement", profile: "web" }),
    422,
    "work.move_refused",
  );
  const [agent] = await runner(a, "builder", 1);
  expect(((await takeContained(a, agent, "local", list)).run as Json).purpose).toBe("build");
  stop(a, b);
});
