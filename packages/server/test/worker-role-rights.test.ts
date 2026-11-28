/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rights of a machine's role agents (hitmeup-server
// tests/worker_role_rights.rs and worker_role_rights/regressions.rs):
// every boundary checks the machine's current ownership again.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { putGroupMember } from "@hitmeup/store/src/project/groups.ts";
import { principal, principalByName } from "@hitmeup/store/src/project/principals.ts";
import { workRunsHeld } from "@hitmeup/store/src/project/work-run-retire.ts";
import {
  provisionWorkerTeam,
  WORKER_ROLES,
  type WorkerRecipe,
  workerDeviceOwner,
} from "@hitmeup/store/src/project/worker-team.ts";
import { disableAccount } from "@hitmeup/store/src/server/accounts.ts";
import { serverId } from "@hitmeup/store/src/server/index.ts";
import {
  enrollWorker,
  openWorkerSession,
  resolveWorkerSession,
  revokeWorker,
  workerChallenge,
  workerNonce,
} from "@hitmeup/store/src/server/workers.ts";
import { actor, resolveActor } from "../src/actor.ts";
import { getProjectDb } from "../src/projects.ts";
import { now as stNow } from "../src/state.ts";
import {
  agent,
  challenge,
  code,
  type Device,
  enroll,
  key,
  publicKey,
  renew,
  session,
  signed,
  signedFor,
} from "./agent.ts";
import { get, seat } from "./board.ts";
import { allowed, claim, ready } from "./runs.ts";
import { post } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const keyBytes = (seed: number) => new Uint8Array(Buffer.from(publicKey(key(seed)), "base64url"));
const db = (t: Team) => getProjectDb(t.srv.state.projects, t.pid);

function provision(
  t: Team,
  workerId: string,
  seed: number,
  recipes: WorkerRecipe[],
  repo = "app",
  profile = "rust",
) {
  const owner = principalByName(db(t), "alex");
  if (owner === null || owner.account_id === null) throw new Error("alex");
  return provisionWorkerTeam(
    db(t),
    {
      owner_account: owner.account_id,
      actor: owner.id,
      worker_id: workerId,
      public_key: keyBytes(seed),
      group_name: null,
      repo,
      repo_url: repo === "app" ? "https://example.com/app.git" : "https://example.com/other.git",
      author: { name: "Test Owner", email: "owner@example.org" },
      base: "main",
      profile,
      profile_rev: null,
      checks: '[["unit"]]',
      timeout_s: 600,
      rebind_template: false,
      recipes,
    },
    stNow(t.srv.state),
  );
}

const plain = (): WorkerRecipe[] =>
  WORKER_ROLES.map((role) => ({
    role,
    label: role,
    family: "gpt",
    adopt: null,
    override_role: false,
  }));

/** A team on machine `mac` of alex: the builder's device and the machine's id. */
async function fixture(): Promise<[Team, Device, string]> {
  const t = await team();
  const owner = principalByName(db(t), "alex");
  if (owner === null || owner.account_id === null) throw new Error("alex");
  const w = enrollWorker(t.srv.db, owner.account_id, "mac", keyBytes(79), stNow(t.srv.state));
  const made = provision(t, w.id, 79, plain());
  const g = made.grants[1];
  if (g === undefined) throw new Error("builder grant");
  const d: Device = {
    key: key(79),
    project_id: t.pid,
    agent_id: g.agent_id,
    device_id: g.device_id,
    server_id: serverId(t.srv.db),
  };
  return [t, d, w.id];
}

const actorOf = (t: Team, token: string) =>
  actor(new Headers({ authorization: `Bearer ${token}` }), t.srv.state);
const fails = (f: () => unknown) => {
  try {
    f();
    return false;
  } catch {
    return true;
  }
};

function invalidate(t: Team, d: Device, worker: string, kind: string): void {
  const owner = workerDeviceOwner(db(t), d.device_id);
  if (owner === null) throw new Error("owner");
  const now = stNow(t.srv.state);
  const run = (sql: string, args: unknown[] = []) =>
    write(db(t), (c) => c.run(sql, args as never[]));
  switch (kind) {
    case "hardware":
      revokeWorker(t.srv.db, owner.owner_account_id, worker, now);
      break;
    case "disabled":
      disableAccount(t.srv.db, owner.owner_account_id, now);
      break;
    case "demoted":
      run("UPDATE principals SET role='member' WHERE account_id=?1", [owner.owner_account_id]);
      break;
    case "paused":
      run("UPDATE principals SET paused_at=1 WHERE account_id=?1", [owner.owner_account_id]);
      break;
    case "retired":
      run("UPDATE worker_team_grants SET retired_at=1 WHERE device_id=?1", [d.device_id]);
      break;
    case "reassigned":
      run("UPDATE worker_team_workers SET owner_account_id='other' WHERE worker_id=?1", [worker]);
      break;
    case "agent-owner":
      run("UPDATE ownership SET owner_account_id=?2 WHERE agent_id=?1", [
        d.agent_id,
        t.accounts[0],
      ]);
      break;
    case "grant":
      run(
        "UPDATE worker_team_grants SET agent_id=(SELECT id FROM principals WHERE name='bob') WHERE device_id=?1",
        [d.device_id],
      );
      break;
    case "key":
      write(t.srv.db, (c) =>
        c.run("UPDATE workers SET public_key=?2 WHERE id=?1", [worker, new Uint8Array(32).fill(9)]),
      );
      break;
    default:
      throw new Error(kind);
  }
}

const CASES = [
  "hardware",
  "disabled",
  "demoted",
  "paused",
  "retired",
  "reassigned",
  "agent-owner",
  "grant",
  "key",
];

for (const kind of CASES) {
  test(`every boundary checks current ownership again: ${kind}`, async () => {
    const [t, d, worker] = await fixture();
    // A session and a fresh proof for every boundary first, then the one invalidation they all must see.
    const at: [string, string, Json][] = [];
    for (const boundary of ["open", "renew", "claim", "run-renew", "end"]) {
      const s = await session(t.srv, d);
      const [ch, exp] = await challenge(t.srv, d);
      const sess = s.session as Json;
      const proof =
        boundary === "renew"
          ? signedFor(d, ch, exp, null, { op: "renew", sessionId: String(sess.id), generation: 1 })
          : signed(d, ch, exp, null);
      at.push([boundary, String(s.token), proof]);
    }
    for (const [, token] of at) expect(fails(() => actorOf(t, token))).toBe(false);
    invalidate(t, d, worker, kind);
    for (const [boundary, token, proof] of at) {
      let r: Response;
      if (boundary === "open") r = await post(t.srv, "/v1/agent-auth/session", proof);
      else if (boundary === "renew") r = await renew(t.srv, token, proof);
      else if (boundary === "claim")
        r = await call(t.srv, "POST", "/v1/projects/shop/runs/claim", token, { key: "claim" });
      else if (boundary === "run-renew") {
        r = await call(t.srv, "POST", "/v1/projects/shop/runs/missing/renew", token, { fence: 1 });
      } else {
        r = await call(t.srv, "POST", "/v1/projects/shop/runs/missing/end", token, {
          fence: 1,
          key: "end",
          failed: "stopped",
        });
      }
      expect([boundary, r.status]).toEqual([boundary, 401]);
      expect(fails(() => actorOf(t, token))).toBe(true);
    }
  });
}

test("a role projection does not inherit extra principal authority", async () => {
  const [t, d] = await fixture();
  write(db(t), (c) =>
    c.run("INSERT INTO functional_roles(principal_id,role) VALUES (?1,'reviewer')", [d.agent_id]),
  );
  const s = await session(t.srv, d);
  const ip = resolveActor(t.srv.state, actorOf(t, String(s.token)), t.pid);
  expect(ip.me.roles).toEqual(["builder"]);
  const [ch, exp] = await challenge(t.srv, d);
  const proof = signedFor(d, ch, exp, null, {
    op: "renew",
    sessionId: String((s.session as Json).id),
    generation: 1,
  });
  await ok(renew(t.srv, String(s.token), proof));
  const native = await agent(t, t.alex, "native", 80);
  const ns = await session(t.srv, native);
  expect(fails(() => actorOf(t, String(ns.token)))).toBe(false);
  const [queueAgent, queueDevice] = write(db(t), (c) => {
    const row = c
      .query("SELECT agent_id,device_id FROM worker_team_grants WHERE role='queue'")
      .get() as {
      agent_id: string;
      device_id: string;
    };
    c.run("INSERT INTO functional_roles(principal_id,role) VALUES (?1,'builder')", [row.agent_id]);
    return [row.agent_id, row.device_id] as const;
  });
  const q = await session(t.srv, { ...d, agent_id: queueAgent, device_id: queueDevice });
  const r = await call(t.srv, "POST", "/v1/projects/shop/runs/claim", String(q.token), {
    key: "queue-claim",
  });
  expect(r.status).toBe(403);
});

for (const kind of ["hardware", "demoted", "key"]) {
  test(`an invalid machine retires its held runs and releases the ticket: ${kind}`, async () => {
    const [t, d, worker] = await fixture();
    const name = principal(db(t), d.agent_id)?.name ?? "";
    await seat(t, name);
    const profile = await ready(t);
    const token = String((await session(t.srv, d)).token);
    const run = await ok(claim(t, token, "held", allowed(profile)));
    expect(run.run).not.toBeNull();
    expect(workRunsHeld(db(t), d.agent_id, d.device_id).length).toBe(1);
    invalidate(t, d, worker, kind);
    expect(fails(() => actorOf(t, token))).toBe(true);
    expect(workRunsHeld(db(t), d.agent_id, d.device_id)).toEqual([]);
    expect((await get(t, t.bob, "/requests/site/tickets/1")).state).toBe("ready");
  });
}

for (const native of [false, true]) {
  for (const kind of ["expired", "ended", "rotated", "device"]) {
    test(`an extracted identity is checked again at project resolution: native=${native} ${kind}`, async () => {
      const [t, managed] = await fixture();
      const d = native ? await agent(t, t.alex, "native", 80) : managed;
      const s = await session(t.srv, d);
      const a = actorOf(t, String(s.token));
      const sid = String((s.session as Json).id);
      if (kind === "expired") t.srv.clock.advance(900_001);
      else if (kind === "ended")
        write(db(t), (c) => c.run("UPDATE sessions SET ended_at=1 WHERE id=?1", [sid]));
      else if (kind === "rotated") {
        write(db(t), (c) =>
          c.run("UPDATE sessions SET token_hash=?1 WHERE id=?2", [new Uint8Array(32).fill(7), sid]),
        );
      } else
        write(db(t), (c) =>
          c.run("UPDATE agent_devices SET revoked_at=1 WHERE id=?1", [d.device_id]),
        );
      expect(fails(() => resolveActor(t.srv.state, a, t.pid))).toBe(true);
    });
  }
}

for (const kind of ["hardware", "retired", "grant", "key"]) {
  test(`a machine change is checked again at project resolution: ${kind}`, async () => {
    const [t, d, worker] = await fixture();
    const a = actorOf(t, String((await session(t.srv, d)).token));
    invalidate(t, d, worker, kind);
    expect(fails(() => resolveActor(t.srv.state, a, t.pid))).toBe(true);
  });
}

for (const provenance of ["introduced", "independent", "v72", "other-team"]) {
  test(`a replacement retires only the authority provisioning made: ${provenance}`, async () => {
    const [t, d, worker] = await fixture();
    const group = write(
      db(t),
      (c) =>
        (c.query("SELECT group_id FROM worker_teams LIMIT 1").get() as { group_id: string })
          .group_id,
    );
    // A native device for the old principal keeps its session; only provisioned authority goes.
    const native = await enroll(
      t.srv,
      t.name,
      "builder",
      await code(t, t.alex, "builder"),
      key(81),
    );
    const a = actorOf(t, String((await session(t.srv, native)).token));
    const owner = principalByName(db(t), "alex");
    if (owner === null) throw new Error("alex");
    if (provenance === "independent") {
      putGroupMember(db(t), group, d.agent_id, "member", owner.id, stNow(t.srv.state));
      write(db(t), (c) => {
        c.run("DELETE FROM functional_roles WHERE principal_id=?1 AND role='builder'", [
          d.agent_id,
        ]);
        c.run("INSERT INTO functional_roles VALUES (?1,'builder')", [d.agent_id]);
      });
    } else if (provenance === "v72") {
      write(db(t), (c) => {
        c.run("DELETE FROM worker_team_seats WHERE principal_id=?1", [d.agent_id]);
        c.run("DELETE FROM worker_team_functional_roles WHERE principal_id=?1", [d.agent_id]);
      });
    } else if (provenance === "other-team") {
      const labels = [
        "other-coordinator",
        "other-builder",
        "other-reviewer",
        "other-queue",
        "other-host",
      ];
      const recipes = WORKER_ROLES.map((role, i) => ({
        role,
        label: labels[i] ?? role,
        family: "gpt",
        adopt: role === "builder" ? { id: d.agent_id } : null,
        override_role: false,
      }));
      provision(t, worker, 79, recipes, "other-app", "other-rust");
    }
    const target = await agent(t, t.alex, "replacement", 82);
    const recipes = WORKER_ROLES.map((role) => ({
      role,
      label: role,
      family: "gpt",
      adopt: role === "builder" ? { id: target.agent_id } : null,
      override_role: role === "builder",
    }));
    provision(t, worker, 79, recipes);
    const ip = resolveActor(t.srv.state, a, t.pid);
    const hasSeat = write(db(t), (c) =>
      c
        .query(
          "SELECT 1 FROM group_members WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL",
        )
        .get(group, d.agent_id),
    );
    const retained = provenance !== "introduced";
    expect(ip.me.roles.includes("builder")).toBe(retained);
    expect(hasSeat !== null).toBe(retained);
  });
}

test("overlapping machine challenges are independent and one use", async () => {
  const [t, , worker] = await fixture();
  const s = t.srv.db;
  const now = stNow(t.srv.state);
  const h = (n: number) => new Uint8Array(32).fill(n);
  workerChallenge(s, worker, h(1), "first", now + 60_000, now);
  workerChallenge(s, worker, h(2), "second", now + 60_000, now);
  expect(workerNonce(s, worker, h(1), now)).toBe("first");
  openWorkerSession(s, worker, h(1), h(3), now + 900_000, now);
  expect(() => openWorkerSession(s, worker, h(1), h(4), now + 900_000, now)).toThrow();
  workerChallenge(s, worker, h(5), "third", now + 60_000, now);
  openWorkerSession(s, worker, h(2), h(4), now + 900_000, now);
  expect(resolveWorkerSession(s, h(3), now)).not.toBeNull();
  expect(resolveWorkerSession(s, h(4), now)).not.toBeNull();
  workerChallenge(s, worker, h(6), "fourth", now + 120_000, now + 60_000);
  expect(workerNonce(s, worker, h(5), now + 60_000)).toBeNull();
  expect(resolveWorkerSession(s, h(3), now + 60_000)).not.toBeNull();
});
