/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent's life cycle from `hmu` (crates/hmu/tests/cli_agents.rs):
// create, enroll (its owner's machine, and another with a code), act
// `--as`, sessions and renewal, pause, services; projects, invites and
// groups from the command line.

import { expect, setDefaultTimeout, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import * as agentkey from "../src/agentkey.ts";
import { EXIT_AUTH, EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";

// Process tests run real commands and servers.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

const jsonOut = (h: Harness) => JSON.parse(h.out.take().trim()) as { error: Json } & Json;

/** alex is signed in and owns project shop (made with `hmu project new`). */
async function shop(): Promise<Harness> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  expect(await h.run(["project", "new", "shop"])).toBe(EXIT_OK);
  expect(h.out.take()).toContain("created project shop");
  return h;
}

test("project new tells that only members see it and names the invite command", async () => {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  expect(await h.run(["project", "new", "hint-lab"])).toBe(EXIT_OK);
  const text = h.out.take();
  expect(text).toContain("Only the members of hint-lab see it.");
  expect(text).toContain("hmu -p hint-lab invite --role member");
});

test("project new --json keeps its fields and carries no hint", async () => {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  h.out.take();
  expect(await h.run(["--json", "project", "new", "hint-two"])).toBe(EXIT_OK);
  const v = jsonOut(h);
  expect(v.name).toBe("hint-two");
  expect(typeof v.id).toBe("string");
  const raw = JSON.stringify(v);
  expect(raw).not.toContain("Only the members");
  expect(raw).not.toContain("invite");
});

test("an owner enrolls their own machine and acts as the agent", async () => {
  const h = await shop();
  let out = await ok(h, ["-p", "shop", "agent", "new", "builder", "--skills", "rust,go"]);
  expect(out).toContain("created agent builder");
  expect(out).toContain("hmu agent enroll shop/builder");
  out = await ok(h, ["agent", "enroll", "shop/builder"]);
  expect(out.startsWith("Enrolled this machine as shop/builder")).toBe(true);
  const key = agentkey.load(h.configDir(), "shop", "builder");
  expect(key?.store).toBe("file");
  expect(statSync(join(h.configDir(), "agents/shop/builder.json")).mode & 0o777).toBe(0o600);
  // Acting as the agent needs no project flag: its own project. (A new agent
  // posts in groups and DMs; #all needs `broadcast`.)
  await ok(h, ["-p", "shop", "group", "new", "ci", "--members", "@builder"]);
  out = await ok(h, ["--as", "shop/builder", "send", "#ci", "build", "812", "green"]);
  expect(out.startsWith("sent ")).toBe(true);
  expect(await ok(h, ["-p", "shop", "chat", "#ci"])).toContain("@builder: build 812 green");
  expect(await h.run(["--json", "--as", "shop/builder", "send", "#*", "hi"])).toBe(EXIT_ERROR);
  expect(jsonOut(h).error.code).toBe("scope.forbidden");
  await ok(h, ["-p", "shop", "send", "#*", "@builder", "rebuild", "arm64"]);
  expect(await ok(h, ["--as", "shop/builder", "inbox", "--wake"])).toContain(
    '"@builder rebuild arm64"',
  );
  // One cached session serves both commands; a new one is s2.
  const s = JSON.parse(
    (await ok(h, ["--as", "shop/builder", "--json", "session", "start"])).trim(),
  ) as Json;
  expect(s.alias).toBe("s2");
  const devices = await ok(h, ["-p", "shop", "agent", "devices", "builder"]);
  expect(devices).toContain(key?.device_id ?? "?");
  expect(devices).toContain("laptop");
  // Enrolling the same agent twice on one machine is refused.
  expect(await h.run(["--json", "agent", "enroll", "shop/builder"])).toBe(EXIT_ERROR);
  expect(jsonOut(h).error.code).toBe("client.already_enrolled");
});

test("another machine enrolls with a one-time code", async () => {
  const h = await shop();
  await ok(h, ["-p", "shop", "agent", "new", "builder"]);
  const v = JSON.parse(
    (await ok(h, ["-p", "shop", "--json", "agent", "code", "builder"])).trim(),
  ) as Json;
  const code = String(v.code);
  // A build node: no login, the server and code from the environment.
  const node = join(h.dir, "node");
  const vars = { HMU_SERVER: h.srv.url, HMU_ENROLL_CODE: code };
  expect(await h.run(["agent", "enroll", "shop/builder", "--name", "ram7"], vars, node)).toBe(
    EXIT_OK,
  );
  expect(h.out.take()).toContain("(ram7)");
  const server = { HMU_SERVER: h.srv.url };
  expect(
    await h.run(["--as", "shop/builder", "send", "dm:@alex", "from", "ram7"], server, node),
  ).toBe(EXIT_OK);
  h.out.take();
  // The code was single use.
  expect(
    await h.run(["--json", "agent", "enroll", "shop/builder"], vars, join(h.dir, "node2")),
  ).toBe(EXIT_AUTH);
  expect(jsonOut(h).error.code).toBe("enroll.code_invalid");
  // Without a code or a login, enrollment says what it needs.
  expect(
    await h.run(["--json", "agent", "enroll", "shop/builder"], server, join(h.dir, "node3")),
  ).toBe(EXIT_ERROR);
  expect(jsonOut(h).error.code).toBe("client.no_code");
});

test("sessions renew near expiry and stop when paused", async () => {
  const h = await shop();
  await ok(h, ["-p", "shop", "agent", "new", "builder"]);
  await ok(h, ["agent", "enroll", "shop/builder"]);
  await ok(h, ["--as", "shop/builder", "inbox"]);
  const key = agentkey.load(h.configDir(), "shop", "builder");
  const s = agentkey.loadSession(h.configDir(), key?.agent_id ?? "");
  if (key === undefined || s === undefined) throw new Error("no session");
  // Pretend it expires in a minute: the next command renews it.
  const old = s.token;
  agentkey.saveSession(h.configDir(), key.agent_id, { ...s, expires_at: Date.now() + 60_000 });
  await ok(h, ["--as", "shop/builder", "inbox"]);
  const renewed = agentkey.loadSession(h.configDir(), key.agent_id);
  expect([renewed?.session_id, renewed?.alias]).toEqual([s.session_id, "s1"]);
  expect(renewed?.token).not.toBe(old);
  // Paused: the agent can't act, and says so with exit 3.
  await ok(h, ["-p", "shop", "agent", "pause", "builder"]);
  expect(await h.run(["--as", "shop/builder", "inbox"])).toBe(EXIT_AUTH);
  h.err.take();
  await ok(h, ["-p", "shop", "agent", "resume", "builder"]);
  await ok(h, ["--as", "shop/builder", "inbox"]);
  // Unknown agents and the keychain store fail clearly.
  expect(await h.run(["--json", "--as", "shop/ghost", "inbox"])).toBe(EXIT_ERROR);
  expect(jsonOut(h).error.code).toBe("client.not_enrolled");
  expect(await h.run(["--json", "agent", "enroll", "shop/other", "--store", "keychain"])).toBe(
    EXIT_ERROR,
  );
  expect(jsonOut(h).error.code).toBe("auth.keystore_locked");
});

test("invites, groups and service tokens from the command line", async () => {
  const h = await shop();
  const v = JSON.parse((await ok(h, ["-p", "shop", "--json", "invite"])).trim()) as Json;
  const bob = await h.tokenFor("bob");
  expect(await h.runAs(bob, ["join", String(v.url)])).toBe(EXIT_OK);
  expect(h.out.take()).toBe("joined shop as member\n");
  await ok(h, ["-p", "shop", "group", "new", "ops", "--members", "@bob"]);
  await ok(h, ["-p", "shop", "agent", "new", "ci", "--service"]);
  await ok(h, ["-p", "shop", "group", "add", "ops", "ci"]);
  const t = JSON.parse(
    (await ok(h, ["-p", "shop", "--json", "agent", "token", "ci", "--scope", "post:#ops"])).trim(),
  ) as Json;
  expect(
    await h.runAs(String(t.token), ["-p", "shop", "send", "#ops", "deploy", "812", "done"]),
  ).toBe(EXIT_OK);
  h.out.take();
  expect(await h.runAs(bob, ["-p", "shop", "chat", "#ops"])).toBe(EXIT_OK);
  expect(h.out.take()).toContain("@ci: deploy 812 done");
  expect(await ok(h, ["project", "list"])).toContain("shop");
});
