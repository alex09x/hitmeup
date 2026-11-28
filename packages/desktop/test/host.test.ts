/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desktop app's network process as the window's shell runs it: one JSON
// message a line on stdin and stdout, against a real server. Its first word
// says no sign-in is kept; a first run signs in and a desk starts on it; the
// window's own starter speaks to it; a star and the appearance are kept for
// the next start, which opens on the saved sign-in.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import type { FromHost, ToHost } from "../src/host.ts";

setDefaultTimeout(60_000);
const srv = startTestHmud();
afterAll(() => srv.stop());
const main = join(import.meta.dir, "../src/net/main.ts");

/** The network process in `dir`: what it says, and a line to it. */
function start(dir: string) {
  const p = Bun.spawn([process.execPath, main], {
    env: { ...process.env, HITMEUP_DESKTOP_DIR: dir, HOSTNAME: "studio" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const heard: FromHost[] = [];
  void (async () => {
    let buf = "";
    const reader = p.stdout.getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      buf += new TextDecoder().decode(r.value);
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        heard.push(JSON.parse(buf.slice(0, nl)) as FromHost);
        buf = buf.slice(nl + 1);
      }
    }
  })();
  const send = (m: ToHost) => {
    p.stdin.write(`${JSON.stringify(m)}\n`);
    p.stdin.flush();
  };
  async function hear<T>(f: (m: FromHost) => T | undefined, ms = 20_000): Promise<T> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      while (heard.length > 0) {
        const t = f(heard.shift() as FromHost);
        if (t !== undefined) return t;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("not heard in time");
  }
  return { p, send, hear, heard };
}

test("a first run signs in, a desk starts, and the next start opens on it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hmu-desktop-host-"));
  const alex = srv.createAccount("hostalex");
  const one = start(dir);
  try {
    const hello = await one.hear((m) => (m.k === "hello" ? m : undefined));
    expect(hello.who).toBeUndefined();
    expect(hello.appearance).toBe("dark");
    expect(hello.favorites).toEqual([]);
    // A page that started a sign-in, cancelled it, and reloaded: the new page counts from 1 again.
    one.send({ k: "signin", cmd: { c: "begin", attempt: 1, origin: srv.url } });
    one.send({ k: "signin", cmd: { c: "cancel" } });
    one.send({ k: "hello" });
    await one.hear((m) => (m.k === "hello" ? m : undefined));
    // One whose sign-in was still waiting: approved after the reload, it saves nothing, says nothing.
    one.send({ k: "signin", cmd: { c: "begin", attempt: 1, origin: srv.url } });
    const old = await one.hear((m) => (m.k === "signin" && m.ev.e === "code" ? m.ev : undefined));
    one.send({ k: "hello" });
    await one.hear((m) => (m.k === "hello" ? m : undefined));
    srv.approve(old.user_code, alex.id);
    await Bun.sleep(1500);
    expect(one.heard.some((m) => m.k === "signin" && m.ev.e === "done")).toBe(false);
    expect(existsSync(join(dir, "session.json"))).toBe(false);
    one.send({ k: "signin", cmd: { c: "begin", attempt: 1, origin: srv.url } });
    const code = await one.hear((m) => (m.k === "signin" && m.ev.e === "code" ? m.ev : undefined));
    srv.approve(code.user_code, alex.id);
    const done = await one.hear((m) => (m.k === "signin" && m.ev.e !== "code" ? m.ev : undefined));
    if (done.e !== "done") throw new Error(JSON.stringify(done));
    expect(done.who.username).toBe("hostalex");
    // No token reaches the window.
    expect(JSON.stringify(done)).not.toContain("token");
    one.send({ k: "desk_start", desk: 1 });
    const status = await one.hear((m) =>
      m.k === "desk" && m.desk === 1 && m.ev.e === "status" && m.ev.line === "connected"
        ? true
        : undefined,
    );
    expect(status).toBe(true);
    one.send({ k: "star", req: 1, project: "P1", on: true });
    expect(await one.hear((m) => (m.k === "starred" ? m.result : undefined))).toEqual({
      ok: true,
      value: ["P1"],
    });
    one.send({ k: "appearance", value: "light" });
    expect(await one.hear((m) => (m.k === "appearance_kept" ? m.result : undefined))).toEqual({
      ok: true,
      value: null,
    });
    // A CA file that is not there: refused, nothing staged.
    one.send({ k: "stage_ca", req: 2, path: join(dir, "no-such-ca.pem") });
    const staged = await one.hear((m) => (m.k === "staged" ? m.result : undefined));
    expect(staged.ok).toBe(false);
  } finally {
    one.p.stdin.end();
    await one.p.exited;
  }
  // The window gone, the process ended; started again it opens on the saved sign-in and what was kept.
  const two = start(dir);
  try {
    const hello = await two.hear((m) => (m.k === "hello" ? m : undefined));
    expect(hello.who?.username).toBe("hostalex");
    expect(hello.appearance).toBe("light");
    expect(hello.favorites).toEqual(["P1"]);
    // A page that reloaded asks for the first word again, and gets the same.
    two.send({ k: "hello" });
    const again = await two.hear((m) => (m.k === "hello" ? m : undefined));
    expect(again.who?.username).toBe("hostalex");
    expect(again.favorites).toEqual(["P1"]);
  } finally {
    two.p.stdin.end();
    expect(await two.p.exited).toBe(0);
  }
});

test("the window's page and the shell build", async () => {
  // The page is a browser bundle: nothing of Node, files or locks reaches it.
  const r = await Bun.build({
    entrypoints: [join(import.meta.dir, "../src/ui/main.ts")],
    target: "browser",
    format: "iife",
  });
  expect(r.success).toBe(true);
  const js = await r.outputs[0]?.text();
  expect(js).not.toContain("node:fs");
  expect(js).not.toContain("bun:ffi");
  for (const entry of ["../src/shell/main.ts", "../src/shell/preload.ts"]) {
    const s = await Bun.build({
      entrypoints: [join(import.meta.dir, entry)],
      target: "node",
      format: "cjs",
      external: ["electron"],
    });
    expect(s.success).toBe(true);
  }
});
