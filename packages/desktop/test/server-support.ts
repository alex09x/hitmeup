/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A real server for the network side's tests (crates/hitmeup-desktop
// tests/common/server.rs): alex signed in as a desktop owning project `shop`,
// members signed in as CLIs, a desk's network side started on it, and waits
// for its events or its live state.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admin, Client, login } from "@hitmeup/client";
import { session } from "@hitmeup/desktop-core";
import type { TestHmud } from "@hitmeup/server/src/testing.ts";
import { Bridge, type BridgeOptions } from "../src/net/bridge.ts";
import type { Event } from "../src/protocol.ts";

type Account = ReturnType<TestHmud["createAccount"]>;

const now = async () => {};

/** A desktop sign-in made for a test. */
export type Desktop = { acc: Account; s: session.Session; dir: string; pid: string };

/** `name` signed in as a desktop (its session kept in a new folder), owning a new project `project`. */
export async function desktopOf(srv: TestHmud, name = "alex", project = "shop"): Promise<Desktop> {
  const acc = srv.createAccount(name);
  const dir = mkdtempSync(join(tmpdir(), "hmu-desktop-net-"));
  const p = await session.begin(srv.url, "studio");
  srv.approve(p.userCode, acc.id);
  const s = await p.complete(dir, now);
  const made = (await admin.createProject(session.clientOf(s), project)) as { id: string };
  return { acc, s, dir, pid: made.id };
}

/** `account` signed in as a CLI. */
export async function cli(srv: TestHmud, account: Account): Promise<Client> {
  const c = new Client(srv.url);
  const start = await login.startLogin(c, "laptop", "cli");
  srv.approve(start.user_code, account.id);
  const done = await login.finishLogin(c, start, now);
  return c.withToken(done.token);
}

/** A desk's network side on `s`: its events kept, and waited for. */
export function bridgeOf(s: session.Session, dir: string, options: BridgeOptions = {}) {
  const seen: Event[] = [];
  let poke: (() => void) | undefined;
  const b = new Bridge(
    s,
    dir,
    (e) => {
      seen.push(e);
      poke?.();
    },
    options,
  );
  /** Until an event `f` takes something from (20 s at most): what it took. Earlier events are passed over. */
  async function event<T>(f: (e: Event) => T | undefined, ms = 20_000): Promise<T> {
    const until = Date.now() + ms;
    for (;;) {
      while (seen.length > 0) {
        const e = seen.shift() as Event;
        const t = f(e);
        if (t !== undefined) return t;
      }
      const left = until - Date.now();
      if (left <= 0) throw new Error("no such event in time");
      await new Promise<void>((r) => {
        poke = r;
        setTimeout(r, Math.min(left, 200));
      });
    }
  }
  return { b, event, seen };
}

/** Until `cond` holds (20 s at most). */
export async function until(
  what: string,
  cond: () => boolean | Promise<boolean>,
  ms = 20_000,
): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`never: ${what}`);
}
