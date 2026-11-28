/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu watch` against a real server (crates/hmu/tests/cli_watch.rs): live
// notices as one-line pointers, resuming from the saved cursor, agents'
// timelines, an agent watch that survives a token rotation, dropped
// connections and outages, and a login that changed while away.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { projectPath } from "@hitmeup/server/src/projects.ts";
import * as agentkey from "../src/agentkey.ts";
import * as creds from "../src/creds.ts";
import { EXIT_AUTH, EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { projectId } from "./messaging-support.ts";
import { proxy } from "./tcp-proxy.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** `hmu args…` that must succeed (as `token` if given): its output. */
async function ok(h: Harness, args: string[], token?: string): Promise<string> {
  const code = token === undefined ? await h.run(args) : await h.runAs(token, args);
  if (code !== EXIT_OK) throw new Error(`hmu ${args.join(" ")}: exit ${code}: ${h.err.take()}`);
  return h.out.take();
}

/** `hmu args…` that must succeed (as `token` if given), its output left for a watch running at the same time. */
async function must(h: Harness, args: string[], token?: string): Promise<void> {
  const code = token === undefined ? await h.run(args) : await h.runAs(token, args);
  expect([args.join(" "), code]).toEqual([args.join(" "), EXIT_OK]);
}

/** alex (logged in) owns `shop`; bob is a member (joined by invite) with his own token. */
async function shop(): Promise<[Harness, string]> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  await ok(h, ["project", "new", "shop"]);
  const inv = JSON.parse(
    (await ok(h, ["-p", "shop", "--json", "invite"])).trimEnd().split("\n").at(-1) ?? "{}",
  ) as Json;
  const bob = await h.tokenFor("bob");
  await ok(h, ["join", String(inv.token)], bob);
  return [h, bob];
}

/** builder, alex's agent, enrolled here. */
async function builder(h: Harness): Promise<void> {
  await ok(h, ["-p", "shop", "agent", "new", "builder"]);
  await ok(h, ["agent", "enroll", "shop/builder"]);
}

const notices = (out: string) => out.split("\n").filter((l) => l.startsWith("hmu "));
const vars = (h: Harness, token: string, server: string) => ({
  ...h.vars,
  HMU_TOKEN: token,
  HMU_SERVER: server,
});

test("a notice is one pointer line and watch resumes", async () => {
  const [h, bob] = await shop();
  const [code] = await Promise.all([
    h.run(["watch", "--count", "1"]),
    (async () => {
      await later(300);
      expect(await h.runAs(bob, ["-p", "shop", "send", "dm:@alex", "ping"])).toBe(EXIT_OK);
    })(),
  ]);
  expect(code).toBe(EXIT_OK);
  const notice = notices(h.out.take())[0] ?? "";
  for (const part of ["from @bob in a DM", '"ping"', "-> hmu -p shop read "])
    expect(notice).toContain(part);
  // Messages sent while nobody watched arrive on the next watch, in order.
  for (const body of ["one", "two"]) await ok(h, ["-p", "shop", "send", "dm:@alex", body], bob);
  h.out.take();
  expect(await h.run(["watch", "--count", "2"])).toBe(EXIT_OK);
  const lines = notices(h.out.take());
  expect([lines[0]?.includes('"one"'), lines[1]?.includes('"two"')]).toEqual([true, true]);
});

test("an agent watches its project timeline", async () => {
  const [h, bob] = await shop();
  await builder(h);
  const [code] = await Promise.all([
    h.run(["--as", "shop/builder", "watch", "--timeline", "--count", "1"]),
    (async () => {
      await later(300);
      await must(h, ["-p", "shop", "send", "#*", "hello", "everyone"], bob);
    })(),
  ]);
  expect(code).toBe(EXIT_OK);
  const out = h.out.take();
  expect(
    out.split("\n").some((l) => l.startsWith("#all ") && l.endsWith("@bob: hello everyone")),
  ).toBe(true);
});

test("an agent watch survives a token rotation", async () => {
  const [h, bob] = await shop();
  await builder(h);
  // The agent takes a delivery with its session s1.
  await ok(h, ["-p", "shop", "send", "dm:@builder", "take", "me"], bob);
  const v = JSON.parse((await ok(h, ["--as", "shop/builder", "--json", "inbox"])).trim()) as Json;
  const taken = String((((v.items as Json[])[0] as Json).message as Json).id);
  await ok(h, ["--as", "shop/builder", "take", taken]);
  const key = agentkey.load(h.configDir(), "shop", "builder");
  if (key === undefined) throw new Error("builder's key");
  const s1 = agentkey.loadSession(h.configDir(), key.agent_id);
  if (s1 === undefined) throw new Error("builder's session");
  const [code] = await Promise.all([
    h.run(["--as", "shop/builder", "watch", "--count", "1"]),
    (async () => {
      await later(300);
      // Another command renews the session: the watch's token dies.
      const s = agentkey.loadSession(h.configDir(), key.agent_id);
      if (s !== undefined)
        agentkey.saveSession(h.configDir(), key.agent_id, { ...s, expires_at: 0 });
      expect(await h.run(["--as", "shop/builder", "inbox"])).toBe(EXIT_OK);
      await later(500);
      expect(await h.runAs(bob, ["-p", "shop", "send", "#*", "@builder", "still", "there?"])).toBe(
        EXIT_OK,
      );
    })(),
  ]);
  expect(code).toBe(EXIT_OK);
  expect(h.out.take()).toContain('"@builder still there?"');
  // The watch took over the RENEWED session, not a new one: the lease it holds stays with it.
  const now = agentkey.loadSession(h.configDir(), key.agent_id);
  expect([now?.session_id, now?.alias]).toEqual([s1.session_id, "s1"]);
  const after = JSON.parse(
    (await ok(h, ["--as", "shop/builder", "--json", "inbox"])).trim(),
  ) as Json;
  const d = (after.items as Json[]).find((x) => (x.message as Json).id === taken);
  expect(d?.taken_by).toBe(s1.session_id);
});

test("accounts sharing a config dir keep their own positions", async () => {
  const [h, bob] = await shop();
  const asBob = vars(h, bob, h.srv.url);
  // bob's position: after "b1".
  const [c1] = await Promise.all([
    h.run(["watch", "--count", "1"], asBob),
    (async () => {
      await later(300);
      await must(h, ["-p", "shop", "send", "dm:@bob", "b1"]);
    })(),
  ]);
  expect(c1).toBe(EXIT_OK);
  h.out.take();
  // "b2" waits for bob; meanwhile alex, in the same config dir, watches past it.
  await ok(h, ["-p", "shop", "send", "dm:@bob", "b2"]);
  const [c2] = await Promise.all([
    h.run(["watch", "--count", "1"]),
    (async () => {
      await later(300);
      await must(h, ["-p", "shop", "send", "dm:@alex", "a1"], bob);
    })(),
  ]);
  expect(c2).toBe(EXIT_OK);
  h.out.take();
  // bob resumes from HIS position: b2 is still there.
  expect(await h.run(["watch", "--count", "1"], asBob)).toBe(EXIT_OK);
  expect(h.out.take()).toContain('"b2"');
});

test("each subscription keeps its own position", async () => {
  const [h, bob] = await shop();
  await ok(h, ["-p", "shop", "group", "new", "ops", "--members", "@bob"]);
  // Positions for the inbox watch and a #ops watch.
  const [c1] = await Promise.all([
    h.run(["watch", "--count", "1"]),
    (async () => {
      await later(300);
      await must(h, ["-p", "shop", "send", "dm:@alex", "start"], bob);
    })(),
  ]);
  expect(c1).toBe(EXIT_OK);
  const ops = ["-p", "shop", "watch", "--chat", "#ops", "--count", "1"];
  const [c2] = await Promise.all([
    h.run(ops),
    (async () => {
      await later(300);
      expect(await h.run(["-p", "shop", "send", "#ops", "warm"])).toBe(EXIT_OK);
    })(),
  ]);
  expect(c2).toBe(EXIT_OK);
  h.out.take();
  // A wake in #all at seq N, then a #ops message at N+1.
  await ok(h, ["-p", "shop", "send", "#*", "@alex", "look"], bob);
  await ok(h, ["-p", "shop", "send", "#ops", "ops", "news"], bob);
  expect(await h.run(ops)).toBe(EXIT_OK);
  expect(h.out.take()).toContain("ops news");
  // The inbox watch still has the #all wake.
  expect(await h.run(["watch", "--count", "1"])).toBe(EXIT_OK);
  expect(h.out.take()).toContain('"@alex look"');
  // The same watch twice at once: the second is refused.
  const [a, b] = await Promise.all([
    h.run(["--json", "watch", "--count", "1"]),
    (async () => {
      await later(300);
      const c = await h.run(["--json", "watch", "--count", "1"]);
      await later(200);
      expect(await h.runAs(bob, ["-p", "shop", "send", "dm:@alex", "end"])).toBe(EXIT_OK);
      return c;
    })(),
  ]);
  expect([a, b]).toEqual([EXIT_OK, EXIT_ERROR]);
  expect(h.out.take()).toContain("client.watch_busy");
});

test("a watch survives a dropped connection and an outage", async () => {
  const [h, bob] = await shop();
  const p = proxy(h.srv.url);
  const [code] = await Promise.all([
    h.run(["watch", "--count", "2"], vars(h, bob, p.url)),
    (async () => {
      await later(300);
      await must(h, ["-p", "shop", "send", "dm:@bob", "one"]);
      await later(300);
      // The connection drops and the server is unreachable for a while; a message arrives meanwhile.
      p.up = false;
      p.kill();
      await must(h, ["-p", "shop", "send", "dm:@bob", "two"]);
      await later(600);
      p.up = true;
    })(),
  ]);
  expect(code).toBe(EXIT_OK);
  const lines = notices(h.out.take());
  expect([lines[0]?.includes('"one"'), lines[1]?.includes('"two"')]).toEqual([true, true]);
});

test("an agent whose cached session died reconnects at start", async () => {
  const [h, bob] = await shop();
  await builder(h);
  await ok(h, ["--as", "shop/builder", "inbox"]);
  // Pause and resume end the cached session: the upgrade gets 401.
  await ok(h, ["-p", "shop", "agent", "pause", "builder"]);
  await ok(h, ["-p", "shop", "agent", "resume", "builder"]);
  const [code] = await Promise.all([
    h.run(["--as", "shop/builder", "watch", "--count", "1"]),
    (async () => {
      await later(500);
      await must(h, ["-p", "shop", "send", "dm:@builder", "hello"], bob);
    })(),
  ]);
  expect(code).toBe(EXIT_OK);
  const out = h.out.take();
  expect(out).toContain('"hello"');
  expect(out).toContain("-> hmu -p ");
  // A paused agent can't: exit 3, with the server's reason.
  await ok(h, ["-p", "shop", "agent", "pause", "builder"]);
  expect(await h.run(["--as", "shop/builder", "watch", "--count", "1"])).toBe(EXIT_AUTH);
});

test("a peer that never answers the subscription is retried", async () => {
  const [h, bob] = await shop();
  const p = proxy(h.srv.url, true);
  const run = h.run(["watch", "--count", "1"], {
    ...vars(h, bob, p.url),
    HMU_STREAM_OPEN_MS: "300",
  });
  // It never finishes (nothing answers), but it doesn't hang on the first connection either.
  const r = await Promise.race([run, later(3000).then(() => "running")]);
  expect(r).toBe("running");
  expect(p.count() >= 2).toBe(true);
  p.up = false;
  p.kill();
});

test("a login changed while away stops the watch", async () => {
  const [h, bob] = await shop();
  const p = proxy(h.srv.url);
  const dir = join(h.dir, "cfg-shared");
  const login = (token: string, username: string) => ({
    server: p.url,
    token,
    device_id: "d",
    username,
  });
  creds.save(dir, login(bob, "bob"));
  const carol = await h.tokenFor("carol");
  const [code] = await Promise.all([
    h.run(["watch", "--count", "5"], h.vars, dir),
    (async () => {
      await later(300);
      await must(h, ["-p", "shop", "send", "dm:@bob", "one"]);
      await later(300);
      // Away: meanwhile the saved login becomes carol's.
      p.up = false;
      p.kill();
      creds.save(dir, login(carol, "carol"));
      await later(300);
      p.up = true;
    })(),
  ]);
  expect(code).toBe(EXIT_ERROR);
  // carol never continues bob's position.
  expect(h.err.take()).toContain("login changed");
});

test("spellings of one subscription share one position", async () => {
  const [h, bob] = await shop();
  await ok(h, ["-p", "shop", "group", "new", "ops", "--members", "@bob"]);
  const [code] = await Promise.all([
    h.run(["-p", "shop", "watch", "--chat", "#ops", "--count", "1"]),
    (async () => {
      await later(300);
      await must(h, ["-p", "shop", "send", "#ops", "first"]);
    })(),
  ]);
  expect(code).toBe(EXIT_OK);
  h.out.take();
  await ok(h, ["-p", "shop", "send", "#ops", "while", "away"], bob);
  // The same chat by another spelling, twice: the saved position, not the log end.
  const id = projectId(h, "shop");
  expect(
    await ok(h, ["-p", id, "watch", "--chat", "#OPS", "--chat", "#ops", "--count", "1"]),
  ).toContain("while away");
});

test("a transient failure while signing in again keeps the watch", async () => {
  const [h, bob] = await shop();
  const p = proxy(h.srv.url);
  await ok(h, ["-p", "shop", "agent", "new", "builder"]);
  // Enrolled through the proxy: the agent's server is the proxy.
  const token = creds.load(h.configDir())?.token ?? "";
  const via = { ...h.vars, HMU_SERVER: p.url, HMU_TOKEN: token };
  expect(await h.run(["agent", "enroll", "shop/builder"], via)).toBe(EXIT_OK);
  await ok(h, ["--as", "shop/builder", "inbox"]);
  // The cached session ends under the agent.
  await ok(h, ["-p", "shop", "agent", "pause", "builder"]);
  await ok(h, ["-p", "shop", "agent", "resume", "builder"]);
  // The watch's upgrade is refused (connection 1); its first sign-in attempt (connection 2) breaks.
  p.dropAt = p.count() + 1;
  const [code] = await Promise.all([
    h.run(["--as", "shop/builder", "watch", "--count", "1"]),
    (async () => {
      await later(800);
      await must(h, ["-p", "shop", "send", "dm:@builder", "still", "there?"], bob);
    })(),
  ]);
  expect(code).toBe(EXIT_OK);
  expect(h.out.take()).toContain('"still there?"');
});

test("a server error frame is retried from the saved position", async () => {
  const [h, bob] = await shop();
  await builder(h);
  // builder takes a DM (a lease)...
  const sent = JSON.parse(
    (await ok(h, ["-p", "shop", "--json", "send", "dm:@builder", "fix", "it"], bob)).trim(),
  ) as Json;
  await ok(h, ["--as", "shop/builder", "take", String((sent.message as Json).id)]);
  // ...writes to deliveries fail for a while (the lease sweep then sends an error frame), and the lease lapses.
  const db = new Database(projectPath(h.srv.state.projects, projectId(h, "shop")));
  db.exec(
    "CREATE TRIGGER no_writes BEFORE UPDATE ON deliveries BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
  );
  h.clock.advance(10 * 60_000 + 1);
  const [code] = await Promise.all([
    h.run(["--as", "shop/builder", "watch", "--count", "1"]),
    (async () => {
      // Long enough for at least one failed sweep.
      await later(7_000);
      db.exec("DROP TRIGGER no_writes;");
    })(),
  ]);
  db.close();
  // The watch outlived the error.
  expect(code).toBe(EXIT_OK);
}, 30_000);
