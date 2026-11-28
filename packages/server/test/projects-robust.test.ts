/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Idempotency-Key on project and group creation, concurrent creates,
// id-shaped names, and broken or foreign project databases
// (hitmeup-server tests/projects_robust.rs).

import { expect, test } from "bun:test";
import { readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDb } from "../src/projects.ts";
import { type TestServer, tempDir, testServer } from "./support.ts";
import { type Json, login } from "./team.ts";

async function call(
  srv: TestServer,
  method: string,
  path: string,
  token: string,
  key: string | null,
  body?: unknown,
): Promise<[number, Json]> {
  const headers: Record<string, string> = { "Hmu-Version": "1", authorization: `Bearer ${token}` };
  if (key !== null) headers["Idempotency-Key"] = key;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await srv.send(path, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  return [r.status, (await r.json().catch(() => null)) as Json];
}

const code = (v: Json) => (v.error as Json | undefined)?.code;

test("project create is idempotent", async () => {
  const dir = tempDir();
  const srv = testServer(dir);
  const [alex] = login(srv, "alex");
  const [s1, a] = await call(srv, "POST", "/v1/projects", alex, "k1", {
    name: "shop",
    display_name: "Shop",
  });
  expect(s1).toBe(200);
  // Same key, same request (keys in another order): the same reply, not name.taken.
  const [s2, b] = await call(srv, "POST", "/v1/projects", alex, "k1", {
    display_name: "Shop",
    name: "shop",
  });
  expect([s2, b.id]).toEqual([200, a.id]);
  // Same key, another request: key reused, nothing created.
  const [s3, e] = await call(srv, "POST", "/v1/projects", alex, "k1", { name: "infra" });
  expect([s3, code(e)]).toEqual([409, "idempotency.key_reused"]);
  expect(((await call(srv, "GET", "/v1/projects", alex, null))[1].items as Json[]).length).toBe(1);
  // Concurrent requests with one key create one project; all get its id.
  const all = await Promise.all(
    Array.from({ length: 6 }, () =>
      call(srv, "POST", "/v1/projects", alex, "k2", { name: "infra" }),
    ),
  );
  expect(all.map(([s]) => s)).toEqual([200, 200, 200, 200, 200, 200]);
  expect(new Set(all.map(([, v]) => v.id)).size).toBe(1);
  // Losing racers removed their project.db.
  expect(readdirSync(join(dir, "projects")).length).toBe(2);
  srv.stop();
});

test("group create is idempotent and unique under races", async () => {
  const srv = testServer();
  const [alex] = login(srv, "alex");
  await call(srv, "POST", "/v1/projects", alex, null, { name: "shop" });
  const path = "/v1/projects/shop/groups";
  const [, g] = await call(srv, "POST", path, alex, "g1", { name: "ops" });
  const [s, again] = await call(srv, "POST", path, alex, "g1", { name: "ops" });
  expect([s, again.id]).toEqual([200, g.id]);
  const [s2, e] = await call(srv, "POST", path, alex, "g1", { name: "dev" });
  expect([s2, code(e)]).toEqual([409, "idempotency.key_reused"]);
  // Two simultaneous creates of #review / #REVIEW: one wins, one gets name.taken (not 500).
  const both = await Promise.all(
    ["review", "REVIEW"].map((name) => call(srv, "POST", path, alex, null, { name })),
  );
  for (const [st, v] of both) if (st !== 200) expect(code(v)).toBe("name.taken");
  expect(both.map(([st]) => st).sort()).toEqual([200, 409]);
  srv.stop();
});

test("id-shaped names are refused", async () => {
  const srv = testServer();
  const [alex] = login(srv, "alex");
  const [, p] = await call(srv, "POST", "/v1/projects", alex, null, { name: "shop" });
  const id = String(p.id);
  // A project can't be named after another project's id (any case).
  const [s, e] = await call(srv, "POST", "/v1/projects", alex, null, { name: id.toLowerCase() });
  expect([s, code(e)]).toEqual([400, "request.invalid"]);
  expect((await call(srv, "POST", "/v1/projects/shop/groups", alex, null, { name: id }))[0]).toBe(
    400,
  );
  // The canonical id still resolves, in any case.
  expect((await call(srv, "GET", `/v1/projects/${id.toLowerCase()}`, alex, null))[0]).toBe(200);
  // So does a member id: PATCH members and group membership.
  const [, me] = await call(srv, "GET", "/v1/me", alex, null);
  const pid = String(((me.projects as Json[])[0] as Json).principal_id).toLowerCase();
  const [s2, v] = await call(srv, "PATCH", `/v1/projects/shop/members/${pid}`, alex, null, {
    roles: ["lead"],
  });
  expect([s2, v.roles]).toEqual([200, ["lead"]]);
  await call(srv, "POST", "/v1/projects/shop/groups", alex, null, { name: "ops" });
  const put = await call(srv, "PUT", `/v1/projects/shop/groups/ops/members/${pid}`, alex, null, {
    role: "admin",
  });
  expect(put[0]).toBe(200);
  srv.stop();
});

test("broken or foreign project files are reported", async () => {
  const dir = tempDir();
  let srv = testServer(dir);
  const clock = srv.clock;
  const [alex] = login(srv, "alex");
  const a = String((await call(srv, "POST", "/v1/projects", alex, null, { name: "shop" }))[1].id);
  const b = String((await call(srv, "POST", "/v1/projects", alex, null, { name: "infra" }))[1].id);
  srv.stop();
  // Swap the two files: each path now holds the other project's database.
  const pa = join(dir, `projects/${a}/project.db`);
  const pb = join(dir, `projects/${b}/project.db`);
  const tmp = join(dir, "swap.db");
  const swap = () => {
    renameSync(pa, tmp);
    renameSync(pb, pa);
    renameSync(tmp, pb);
  };
  swap();
  srv = testServer(dir, clock);
  const [s, e] = await call(srv, "GET", "/v1/projects/shop", alex, null);
  expect([s, code(e)]).toEqual([500, "server.internal"]);
  // The list reports the failure instead of silently dropping projects.
  expect((await call(srv, "GET", "/v1/projects", alex, null))[0]).toBe(500);
  srv.stop();
  // Put them back; a garbage file is reported the same way.
  swap();
  writeFileSync(pb, "not a database");
  srv = testServer(dir, clock);
  expect((await call(srv, "GET", "/v1/projects/shop", alex, null))[0]).toBe(200);
  expect((await call(srv, "GET", "/v1/projects", alex, null))[0]).toBe(500);
  srv.stop();
});

test("concurrent cold opens share one database", async () => {
  const dir = tempDir();
  let srv = testServer(dir);
  const [alex] = login(srv, "alex");
  const pid = String((await call(srv, "POST", "/v1/projects", alex, null, { name: "shop" }))[1].id);
  srv.stop();
  srv = testServer(dir, srv.clock);
  // Many opens of the cold project at once: one open, one shared handle.
  const dbs = await Promise.all(
    Array.from({ length: 8 }, () =>
      Promise.resolve().then(() => getProjectDb(srv.state.projects, pid)),
    ),
  );
  expect(dbs.every((d) => d === dbs[0])).toBe(true);
  srv.stop();
});
