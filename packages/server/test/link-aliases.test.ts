/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A link's alias lives with its project (hitmeup-server
// tests/link_alias_lifecycle.rs): a project created later never takes it
// away, an alias that can't address its link is fixed before the server
// answers its first request, and a project whose aliases can't be repaired
// is not served while the others are.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { normalizeAll } from "../src/fed/alias.ts";
import { projectPath } from "../src/projects.ts";
import { accept, fedTeam, invite } from "./fed-support.ts";
import { type TestServer, testServer } from "./support.ts";
import { call, type Json, ok } from "./team.ts";

const aliases = async (srv: TestServer, token: string) =>
  ((await ok(call(srv, "GET", "/v1/projects/shop/links", token))).items ?? []).map(
    (l: Json) => l.alias,
  );

/** shop links to home (its alias for it is `home`); then shop's server is stopped. */
async function linked() {
  const a = await fedTeam();
  const b = await fedTeam("home");
  await ok(accept(a, { code: await invite(b, b.alex) }));
  expect(await aliases(a.srv, a.alex)).toEqual(["home"]);
  return { a, b, path: projectPath(a.srv.state.projects, a.pid), dir: a.srv.state.config.data_dir };
}

/** The server again on the same folder, prepared as hmud does before serving. */
function restart(dir: string, clock: TestServer["clock"]): TestServer {
  const srv = testServer(dir, clock);
  normalizeAll(srv.state);
  return srv;
}

test("a project created later never takes an alias away", async () => {
  const { a, b, dir } = await linked();
  // A local project named home on the same server; then a restart.
  await ok(call(a.srv, "POST", "/v1/projects", a.alex, { name: "home" }));
  a.srv.stop();
  const srv = restart(dir, a.srv.clock);
  expect(await aliases(srv, a.alex)).toEqual(["home"]);
  srv.stop();
  b.srv.stop();
});

test("an alias equal to its project is fixed before the first request", async () => {
  const { a, b, path, dir } = await linked();
  a.srv.stop();
  // As an older file may have it: the link's alias is this project's name.
  const c = new Database(path);
  c.run("UPDATE links SET alias='shop'");
  c.close();
  const srv = restart(dir, a.srv.clock);
  // The very first request already sees it fixed (from the peer's name).
  expect(await aliases(srv, a.alex)).toEqual(["home"]);
  srv.stop();
  b.srv.stop();
});

test("a project whose namespace can't be repaired is not served", async () => {
  const { a, b, path, dir } = await linked();
  // Another project on the same server, healthy.
  await ok(call(a.srv, "POST", "/v1/projects", a.alex, { name: "other" }));
  a.srv.stop();
  // The alias equals the project's name, and the repair can't be written.
  const c = new Database(path);
  c.run("UPDATE links SET alias='shop'");
  c.run(
    "CREATE TRIGGER no_repair BEFORE UPDATE OF alias ON links BEGIN SELECT RAISE(ABORT, 'read-only'); END",
  );
  c.close();
  const srv = restart(dir, a.srv.clock);
  // Nothing of shop is served (never its ambiguous namespace) ...
  for (const p of ["/v1/projects/shop/links", "/v1/projects/shop/groups"]) {
    const r = await call(srv, "GET", p, a.alex);
    expect([p, r.status >= 500]).toEqual([p, true]);
  }
  // ... while the other project is.
  await ok(call(srv, "GET", "/v1/projects/other/groups", a.alex));
  srv.stop();
  b.srv.stop();
});
