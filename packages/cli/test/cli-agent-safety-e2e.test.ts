/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent identity can't be mixed up or lost (crates/hmu/tests/
// cli_agent_safety.rs): `--as` never falls back to the person's login,
// parallel commands share one renewal, a revoked device is replaced safely,
// and an interrupted enrollment keeps its key.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { enrollMessage } from "@hitmeup/proto/src/agent-auth.ts";
import * as agentkey from "../src/agentkey.ts";
import { creds, EXIT_AUTH, EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";

// Process tests run real commands and servers.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

const jsonOut = (h: Harness) =>
  JSON.parse(h.out.take().trim().split("\n").at(-1) ?? "{}") as { error: Json } & Json;

/** alex owns shop and its agent builder; enrolled on this machine unless `bare`. */
async function enrolled(bare = false): Promise<Harness> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  await ok(h, ["project", "new", "shop"]);
  await ok(h, ["-p", "shop", "agent", "new", "builder"]);
  if (!bare) await ok(h, ["agent", "enroll", "shop/builder"]);
  return h;
}

test("a selected agent never runs a person's command", async () => {
  const h = await enrolled();
  const refused = (code: number) => {
    expect(code).toBe(EXIT_ERROR);
    expect(jsonOut(h).error.code).toBe("client.as_agent");
  };
  refused(await h.run(["--json", "--as", "shop/builder", "project", "new", "x"]));
  refused(await h.run(["--json", "--as", "shop/builder", "whoami"]));
  const vars = { ...h.vars, HMU_AS: "shop/builder" };
  refused(await h.run(["--json", "-p", "shop", "agent", "pause", "builder"], vars));
  refused(await h.run(["--json", "logout"], vars));
  // Nothing happened as alex: no project x, builder not paused, still signed in.
  const list = await ok(h, ["project", "list"]);
  expect(list.split("\n").some((l) => l.startsWith("x "))).toBe(false);
  await ok(h, ["--as", "shop/builder", "inbox"]);
  await ok(h, ["whoami"]);
  // Message commands do run as the agent with HMU_AS.
  expect(await h.run(["inbox"], vars)).toBe(EXIT_OK);
});

test("parallel commands share one renewal", async () => {
  const h = await enrolled();
  await ok(h, ["--as", "shop/builder", "inbox"]);
  const key = agentkey.load(h.configDir(), "shop", "builder");
  const s = agentkey.loadSession(h.configDir(), key?.agent_id ?? "");
  if (key === undefined || s === undefined) throw new Error("no session");
  agentkey.saveSession(h.configDir(), key.agent_id, { ...s, expires_at: Date.now() + 30_000 });
  const inbox = () => h.run(["--as", "shop/builder", "inbox"]);
  expect(await Promise.all([inbox(), inbox(), inbox()])).toEqual([EXIT_OK, EXIT_OK, EXIT_OK]);
  h.out.take();
  const renewed = agentkey.loadSession(h.configDir(), key.agent_id);
  expect([renewed?.session_id, renewed?.alias]).toEqual([s.session_id, "s1"]);
  // Only s1 was ever opened: the next one is s2.
  await ok(h, ["--as", "shop/builder", "--json", "session", "start"]);
  expect(agentkey.loadSession(h.configDir(), key.agent_id)?.alias).toBe("s2");
});

test("a revoked device is replaced, and a live one is kept", async () => {
  const h = await enrolled();
  const old = agentkey.load(h.configDir(), "shop", "builder");
  if (old === undefined) throw new Error("not enrolled");
  // A key that still works is never replaced.
  expect(await h.run(["--json", "agent", "enroll", "shop/builder", "--replace"])).toBe(EXIT_ERROR);
  expect(jsonOut(h).error.code).toBe("client.already_enrolled");
  // Nor while the agent is only paused.
  await ok(h, ["-p", "shop", "agent", "pause", "builder"]);
  expect(await h.run(["--json", "agent", "enroll", "shop/builder", "--replace"])).not.toBe(EXIT_OK);
  h.out.take();
  await ok(h, ["-p", "shop", "agent", "resume", "builder"]);
  expect(agentkey.load(h.configDir(), "shop", "builder")).toEqual(old);
  // Revoked: plain enroll says how; --replace puts the old key aside.
  await ok(h, ["-p", "shop", "agent", "revoke", "builder", old.device_id]);
  expect(await h.run(["agent", "enroll", "shop/builder"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("--replace");
  expect(
    (await ok(h, ["agent", "enroll", "shop/builder", "--replace"])).startsWith(
      "Enrolled this machine as shop/builder",
    ),
  ).toBe(true);
  const fresh = agentkey.load(h.configDir(), "shop", "builder");
  expect(fresh?.device_id).not.toBe(old.device_id);
  // The old key is kept aside, not deleted.
  expect(existsSync(join(h.configDir(), `agents/shop/builder.revoked-${old.device_id}.json`))).toBe(
    true,
  );
  await ok(h, ["--as", "shop/builder", "inbox"]);
  const v = JSON.parse(
    (await ok(h, ["-p", "shop", "--json", "agent", "devices", "builder"])).trim(),
  ) as Json;
  const row = (v.items as Json[]).find((d) => d.id === old.device_id) as Json;
  // The old device stays revoked.
  expect(typeof row.revoked_at).toBe("string");
});

/** Enroll `seed`'s key for shop/builder straight through the API, as if hmu sent it and never saw the reply. */
async function enrollBehindHmu(h: Harness, seed: Uint8Array): Promise<[Json, string]> {
  const token = creds.load(h.configDir())?.token ?? "";
  const post = async (path: string, body: unknown, auth = false) => {
    const r = await fetch(`${h.srv.url}${path}`, {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        "Content-Type": "application/json",
        ...(auth ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const v = (await r.json()) as Json;
    if (!r.ok) throw new Error(`${path}: ${r.status} ${JSON.stringify(v)}`);
    return v;
  };
  const code = String(
    (await post("/v1/projects/shop/agents/builder/enrollment-codes", {}, true)).code,
  );
  const ch = await post("/v1/enroll/challenge", { project: "shop", agent: "builder", code });
  const key = agentkey.signingKeyOf(seed);
  const pk = agentkey.publicKey(key);
  const s = (f: string) => String(ch[f]);
  const msg = enrollMessage(s("server_id"), s("project_id"), s("agent_id"), s("nonce"), pk);
  const v = await post("/v1/enroll", {
    project: "shop",
    agent: "builder",
    code,
    nonce: s("nonce"),
    public_key: pk,
    device_name: "ram7",
    store: "file",
    proof: agentkey.sign(key, msg),
  });
  return [ch, String((v.device as Json).id)];
}

function pending(h: Harness, ch: Json, seed: Uint8Array): agentkey.AgentKey {
  return {
    server: h.srv.url,
    server_id: String(ch.server_id),
    project: "shop",
    project_id: String(ch.project_id),
    agent: "builder",
    agent_id: String(ch.agent_id),
    device_id: "",
    store: "file",
    secret: agentkey.secretOf(seed),
  } as agentkey.AgentKey;
}

const node = (h: Harness, name: string) => {
  const d = join(h.dir, name);
  mkdirSync(d, { recursive: true });
  return d;
};

test("an interrupted enrollment keeps its key and finishes later", async () => {
  const h = await enrolled(true);
  // The code was spent and the device made; the reply never came back.
  const seed = agentkey.generate();
  const [ch, device] = await enrollBehindHmu(h, seed);
  const k = pending(h, ch, seed);
  agentkey.savePending(h.configDir(), k);
  // A second enrollment can't overwrite the reserved key.
  expect(() => agentkey.savePending(h.configDir(), k)).toThrow(/EEXIST/);
  // The owner's machine finds the device by the key's fingerprint.
  expect(await ok(h, ["agent", "enroll", "shop/builder"])).toContain(device);
  const saved = agentkey.load(h.configDir(), "shop", "builder");
  expect([saved?.device_id, saved?.secret]).toEqual([device, k.secret]);
  expect(agentkey.loadPending(h.configDir(), "shop", "builder")).toBeUndefined();
  await ok(h, ["--as", "shop/builder", "inbox"]);
});

test("a node without a login finishes with the device id", async () => {
  const h = await enrolled(true);
  const seed = agentkey.generate();
  const [ch, device] = await enrollBehindHmu(h, seed);
  const n = node(h, "node");
  agentkey.savePending(n, pending(h, ch, seed));
  const vars = { HMU_SERVER: h.srv.url };
  // Without a login it can't look the device up: it says what to pass.
  expect(await h.run(["agent", "enroll", "shop/builder"], vars, n)).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("--device");
  // A wrong device is refused; the right one finishes it.
  expect(
    await h.run(
      ["agent", "enroll", "shop/builder", "--device", "01JD7K3N8P5Q2R9S4T6V8W0X1Y"],
      vars,
      n,
    ),
  ).not.toBe(EXIT_OK);
  expect(await h.run(["agent", "enroll", "shop/builder", "--device", device], vars, n)).toBe(
    EXIT_OK,
  );
  h.out.take();
  expect(await h.run(["--as", "shop/builder", "inbox"], vars, n)).toBe(EXIT_OK);
});

test("a pending key must prove the device it claims", async () => {
  const h = await enrolled(true);
  // A real device of builder, with another key.
  const [ch, existing] = await enrollBehindHmu(h, agentkey.generate());
  // This node's pending key claims that device.
  const n = node(h, "node");
  agentkey.savePending(n, pending(h, ch, agentkey.generate()));
  expect(
    await h.run(
      ["agent", "enroll", "shop/builder", "--device", existing],
      { HMU_SERVER: h.srv.url },
      n,
    ),
  ).toBe(EXIT_AUTH);
  expect(h.err.take()).toContain("isn't device");
  // Nothing saved; still pending.
  expect(agentkey.load(n, "shop", "builder")).toBeUndefined();
  expect(agentkey.loadPending(n, "shop", "builder")).toBeDefined();
});

test("a key that never reached the server enrolls with a fresh code", async () => {
  const h = await enrolled(true);
  // The pending key was saved, then hmu died before the POST: the server has
  // no device with it. (The challenge only gives the ids.)
  const [ch] = await enrollBehindHmu(h, agentkey.generate());
  const seed = agentkey.generate();
  const k = pending(h, ch, seed);
  agentkey.savePending(h.configDir(), k);
  // No surgery on files: enrolling again finishes with the same key.
  expect(await ok(h, ["agent", "enroll", "shop/builder"])).toContain("Enrolled");
  // The pending key, kept.
  expect(agentkey.load(h.configDir(), "shop", "builder")?.secret).toBe(k.secret);
  await ok(h, ["--as", "shop/builder", "inbox"]);
});

test("two enrollments at once leave one working key", async () => {
  const h = await enrolled(true);
  const both = await Promise.all([
    h.run(["agent", "enroll", "shop/builder"]),
    h.run(["agent", "enroll", "shop/builder"]),
  ]);
  // One wins.
  expect(both.filter((c) => c === EXIT_OK).length).toBe(1);
  expect(agentkey.loadPending(h.configDir(), "shop", "builder")).toBeUndefined();
  h.out.take();
  await ok(h, ["--as", "shop/builder", "inbox"]);
});

test("a refused retry never drops a key that may have enrolled", async () => {
  const h = await enrolled(true);
  // The first POST committed; its reply was lost. This node has no login (no
  // owner's list), so that is unknown here.
  const seed = agentkey.generate();
  const [ch, device] = await enrollBehindHmu(h, seed);
  const n = node(h, "node");
  agentkey.savePending(n, pending(h, ch, seed));
  // A retry with a fresh but bad code is refused.
  const bad = { HMU_SERVER: h.srv.url, HMU_ENROLL_CODE: "hmu_e_bad_code" };
  expect(await h.run(["agent", "enroll", "shop/builder"], bad, n)).not.toBe(EXIT_OK);
  h.err.take();
  // The key of a possibly enrolled device is kept.
  expect(agentkey.loadPending(n, "shop", "builder")).toBeDefined();
  // It still proves the original device.
  expect(
    await h.run(
      ["agent", "enroll", "shop/builder", "--device", device],
      { HMU_SERVER: h.srv.url },
      n,
    ),
  ).toBe(EXIT_OK);
});
