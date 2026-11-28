/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The first run's network side against a real server (crates/hitmeup-desktop
// tests/signin.rs): a desktop code, the approved session saved; a given-up
// attempt never saves, even when approved; a closed window saves nothing.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { session } from "@hitmeup/desktop-core";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import { SignInNet } from "../src/net/signin-net.ts";
import type { SignInEvent } from "../src/protocol.ts";

setDefaultTimeout(30_000);

const srv = startTestHmud();
afterAll(() => srv.stop());
const quick = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 50)));

/** A sign-in worker in a fresh folder: its events as they come. */
function worker() {
  const dir = mkdtempSync(join(tmpdir(), "hmu-desktop-signin-"));
  const events: SignInEvent[] = [];
  const net = new SignInNet(dir, "studio", (e) => void events.push(e), quick);
  const next = async (ms: number) => {
    const until = Date.now() + ms;
    while (events.length === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    return events.shift();
  };
  return { dir, net, next };
}

test("only the current attempt saves a session", async () => {
  const alex = srv.createAccount("alex");
  const w = worker();
  // Attempt 1 gets a code, then is given up; approved anyway.
  w.net.handle({ c: "begin", attempt: 1, origin: srv.url });
  const c1 = await w.next(10_000);
  if (c1?.e !== "code" || c1.attempt !== 1) throw new Error(`a code first: ${JSON.stringify(c1)}`);
  expect(c1.url).toContain("/device");
  expect(c1.expires_at).toBeGreaterThan(0);
  w.net.handle({ c: "cancel" });
  srv.approve(c1.user_code, alex.id);
  expect(await w.next(1_000)).toBeUndefined();
  expect(session.load(w.dir)).toBeUndefined();
  // Attempt 3, approved: saved as a desktop.
  w.net.handle({ c: "begin", attempt: 3, origin: srv.url });
  const c3 = await w.next(10_000);
  if (c3?.e !== "code" || c3.attempt !== 3)
    throw new Error(`a code for attempt 3: ${JSON.stringify(c3)}`);
  srv.approve(c3.user_code, alex.id);
  const done = await w.next(10_000);
  if (done?.e !== "done" || done.attempt !== 3)
    throw new Error(`approved: ${JSON.stringify(done)}`);
  const saved = session.load(w.dir);
  expect(saved?.device_id).toBe(done.who.device_id);
  expect(saved?.username).toBe("alex");
  if (saved === undefined) throw new Error("saved");
  const me = await session.clientOf(saved).me();
  expect(me.device.kind).toBe("desktop");
});

test("a closed window saves nothing", async () => {
  const bob = srv.createAccount("bob");
  const w = worker();
  w.net.handle({ c: "begin", attempt: 1, origin: srv.url });
  const c = await w.next(10_000);
  if (c?.e !== "code") throw new Error("a code first");
  // The window is gone, then the code is approved.
  w.net.close();
  srv.approve(c.user_code, bob.id);
  expect(await w.next(1_000)).toBeUndefined();
  expect(session.load(w.dir)).toBeUndefined();
});
