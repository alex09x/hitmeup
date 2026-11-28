/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The web board's pages and the browser's work stream gate
// (hitmeup-server tests/web_work.rs).

import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { events } from "./feed.ts";
import { bget, bpost, browser, fresh, jsonOk, setup } from "./passkey-support.ts";
import type { TestServer } from "./support.ts";

/** The web files built once for this file, as `bun run build` makes them. */
let built = "";
beforeAll(() => {
  built = mkdtempSync(join(tmpdir(), "hmu-web-built-"));
  const web = resolve(import.meta.dir, "../../web");
  const r = Bun.spawnSync([process.execPath, "run", "build.ts", built], {
    cwd: web,
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`web build failed: ${r.stderr.toString()}`);
});

function withWeb(): [TestServer, string] {
  const [srv, token] = fresh();
  srv.state.config.web_assets = built;
  return [srv, token];
}

const FILES = [
  "app.mjs",
  "nav.mjs",
  "board.mjs",
  "detail.mjs",
  "stream.mjs",
  "waiting.mjs",
  "data.mjs",
  "ui.mjs",
  "work.css",
  "shell.css",
  "mark.svg",
  "geist.ttf",
  "geistmono.ttf",
  "Geist-OFL.txt",
  "manifest.webmanifest",
];

test("the web board requires a person and serves its own assets", async () => {
  const [srv, token] = withWeb();
  const p = "/app/p/site/r/guide/t/1";
  const anon = await bget(srv, browser(), p);
  expect(anon.status >= 300 && anon.status < 400).toBe(true);
  expect(String(anon.headers.get("location")).startsWith("/login?next=")).toBe(true);
  const [b] = await setup(srv, token);
  const shell = await bget(srv, b, p);
  expect(shell.status).toBe(200);
  expect(shell.headers.get("cache-control")).toBe("no-store");
  expect(await shell.text()).toContain('data-csrf-cookie="hmu_csrf"');
  for (const file of FILES) {
    const r = await bget(srv, b, `/assets/work/${file}`);
    expect([file, r.status]).toEqual([file, 200]);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  }
  expect((await bget(srv, b, "/assets/work/unknown")).status).toBe(404);
});

test("/app/ and conditional assets", async () => {
  const [srv, token] = withWeb();
  const [b] = await setup(srv, token);
  expect((await bget(srv, b, "/app/")).status).toBe(200);
  for (const file of ["geist.ttf", "work.css", "app.mjs"]) {
    const first = await srv.send(`/assets/work/${file}`);
    expect(first.status).toBe(200);
    const tag = String(first.headers.get("etag"));
    const cached = await srv.send(`/assets/work/${file}`, {
      headers: { "If-None-Match": `W/${tag}` },
    });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("etag")).toBe(tag);
    expect((await cached.arrayBuffer()).byteLength).toBe(0);
    const other = await srv.send(`/assets/work/${file}`, {
      headers: { "If-None-Match": '"old,*,tag"' },
    });
    expect(other.status).toBe(200);
    expect((await other.arrayBuffer()).byteLength).toBeGreaterThan(0);
  }
});

const feed = (srv: TestServer, b: ReturnType<typeof browser>, extra: Record<string, string> = {}) =>
  srv.send("/v1/work-stream", {
    headers: {
      "Hmu-Version": "1",
      cookie: [...b.jar].map(([k, v]) => `${k}=${v}`).join("; "),
      "hmu-csrf": b.jar.get("hmu_csrf") ?? "",
      ...extra,
    },
  });

test("the stream gates notices and replays visible work after the cursor", async () => {
  const [srv, token] = withWeb();
  const [b] = await setup(srv, token);
  const missing = await srv.send("/v1/work-stream", {
    headers: { "Hmu-Version": "1", cookie: [...b.jar].map(([k, v]) => `${k}=${v}`).join("; ") },
  });
  expect(missing.ok).toBe(false);
  const p = await jsonOk(await bpost(srv, b, "/v1/projects", { name: "site" }));
  const stream = await feed(srv, b);
  expect(stream.headers.get("content-type")).toContain("text/event-stream");
  let next = events(stream);
  const ready = String(await next(10_000));
  expect(ready).toContain("event: ready");
  const id =
    ready
      .split("\n")
      .find((l) => l.startsWith("id: "))
      ?.slice(4) ?? "";
  const r = await jsonOk(
    await bpost(srv, b, "/v1/projects/site/requests", {
      chat: "#all",
      title: "Write the guide",
      code: "guide",
    }),
  );
  const changed = String(await next(10_000));
  expect(changed).toContain("event: work");
  expect(changed).toContain(String(p.id));
  expect(changed).not.toContain("Write the guide");
  next = events(await feed(srv, b, { "last-event-id": id }));
  let replay = String(await next(10_000));
  if (!replay.includes("event: work")) replay += String(await next(10_000));
  expect(replay).toContain("event: work");
  const path = "/v1/projects/site/requests/guide/move";
  const body = { if_rev: r.rev, to: "shaping" };
  expect((await bpost(srv, b, path, body)).ok).toBe(true);
  expect((await bpost(srv, b, path, body)).status).toBe(409);
  const reset = events(await feed(srv, b, { "last-event-id": "unknown" }));
  expect(await reset(10_000)).toContain("event: reset");
  expect((await bpost(srv, b, "/v1/auth/logout", {})).status).toBe(204);
  expect(await reset(10_000)).toContain("event: access");
});

test("the board installs as a desktop app: its manifest, linked from the shell", async () => {
  const [srv, token] = withWeb();
  const [b] = await setup(srv, token);
  const shell = await bget(srv, b, "/app");
  expect(String(shell.headers.get("content-security-policy"))).toContain("manifest-src 'self'");
  expect(await shell.text()).toContain(
    '<link rel="manifest" href="/assets/work/manifest.webmanifest">',
  );
  const m = await srv.send("/assets/work/manifest.webmanifest");
  expect(m.headers.get("content-type")).toBe("application/manifest+json");
  const v = (await m.json()) as Record<string, unknown>;
  expect([v.start_url, v.display]).toEqual(["/app", "standalone"]);
  // Only that one manifest is given.
  expect((await srv.send("/assets/work/other.webmanifest")).status).toBe(404);
});
