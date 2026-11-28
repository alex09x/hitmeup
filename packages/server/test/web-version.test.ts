/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The version of the web files: in the answers of API v1, in the first
// event of the live stream and in the page shell (hitmeup-server
// tests/web_version.rs), and the live web asset directory
// (tests/web_assets_dev.rs).

import { beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addMembership, createProject } from "@hitmeup/store/src/server/projects.ts";
import { router } from "../src/app.ts";
import { BUILT_IN } from "../src/web-version.ts";
import { type BrowserLogin, type TestServer, testServer } from "./support.ts";

const HEADER = "hmu-web-version";

beforeAll(() => {
  // The built-in web files, as `bun run build` in packages/web makes them.
  const web = join(import.meta.dir, "../../web");
  const r = Bun.spawnSync([process.execPath, "run", "build.ts", BUILT_IN], {
    cwd: web,
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`web build failed: ${r.stderr.toString()}`);
});

type Send = (path: string, init?: RequestInit) => Promise<Response>;

function header(r: Response): string {
  const v = r.headers.get(HEADER);
  if (v === null) throw new Error(`no ${HEADER} on ${r.status}`);
  return v;
}

const signed = (b: BrowserLogin, extra: Record<string, string> = {}) => ({
  "Hmu-Version": "1",
  cookie: b.cookie,
  "hmu-csrf": b.csrf,
  ...extra,
});

async function apiVersion(send: Send, b: BrowserLogin): Promise<string> {
  const r = await send("/v1/projects", { headers: signed(b) });
  expect(r.status).toBe(200);
  return header(r);
}

async function shell(send: Send, b: BrowserLogin): Promise<string> {
  const r = await send("/app/board", { headers: { cookie: b.cookie }, redirect: "manual" });
  expect(r.status).toBe(200);
  const version = header(r);
  expect(await r.text()).toContain(`data-web-version="${version}"`);
  return version;
}

/** The first event of the work stream, which names the version of its answer. */
async function firstEvent(send: Send, b: BrowserLogin, resume = ""): Promise<string> {
  const extra: Record<string, string> = { accept: "text/event-stream" };
  if (resume !== "") extra["last-event-id"] = resume;
  const r = await send("/v1/work-stream", { headers: signed(b, extra) });
  expect(r.status).toBe(200);
  const version = header(r);
  const reader = (r.body as ReadableStream<Uint8Array>).getReader();
  let text = "";
  const deadline = Date.now() + 10_000;
  while (!text.includes("\n\n")) {
    if (Date.now() > deadline) throw new Error("expected the first event");
    const { value, done } = await reader.read();
    if (done) throw new Error("the stream ended early");
    text += new TextDecoder().decode(value);
  }
  await reader.cancel().catch(() => {});
  const event = text.slice(0, text.indexOf("\n\n"));
  expect(event).toContain(`"web_version":"${version}"`);
  return event;
}

function signedIn(srv: TestServer, name: string, scope: "full" | "recovery" = "full") {
  const a = srv.createAccount(name);
  return [a, srv.browserLogin(a.id, scope)] as const;
}

test("the built-in version is in every API answer, the stream and the shell", async () => {
  const srv = testServer();
  srv.state.config.web_assets = null;
  const [, login] = signedIn(srv, "reader");
  const version = await apiVersion(srv.send, login);
  expect(version.length >= 16 && !version.includes("{")).toBe(true);
  expect(await apiVersion(srv.send, login)).toBe(version);
  // Refusals carry it too: no protocol version, no sign-in, no such route.
  const refusals: [string, RequestInit, number][] = [
    ["/v1/projects", {}, 426],
    ["/v1/projects", { headers: { "Hmu-Version": "1" } }, 401],
    ["/v1/projects/none/board", { headers: { "Hmu-Version": "1", cookie: login.cookie } }, 403],
    ["/v1/no-such-route", {}, 404],
    ["/v1/no-such-route", { headers: { "Hmu-Version": "1" } }, 404],
  ];
  for (const [path, init, status] of refusals) {
    const r = await srv.send(path, init);
    expect([path, r.status]).toEqual([path, status]);
    expect(header(r)).toBe(version);
  }
  expect(await shell(srv.send, login)).toBe(version);
  expect(await firstEvent(srv.send, login)).toContain("event: ready");
  expect(await firstEvent(srv.send, login, "not-a-cursor")).toContain("event: reset");
  // A first check that fails after the stream opened still names it: a
  // project registered without its database file is not served.
  const [lost, lostLogin] = signedIn(srv, "lost");
  createProject(srv.db, "ghost-project", "ghost", 0);
  addMembership(srv.db, {
    account_id: lost.id,
    project_id: "ghost-project",
    principal_id: "ghost-principal",
  });
  expect(await firstEvent(srv.send, lostLogin)).toContain("event: unavailable");
});

test("a web asset directory gives its current version without a restart", async () => {
  const srv = testServer();
  const assets = mkdtempSync(join(tmpdir(), "hmu-web-live-"));
  const twin = mkdtempSync(join(tmpdir(), "hmu-web-twin-"));
  const [, login] = signedIn(srv, "developer");
  const write = (name: string, text: string) => writeFileSync(join(assets, name), text);
  write("index.html", '<body data-web-version="{{web_version}}">');
  write("app.mjs", "export const one=1");
  srv.state.config.web_assets = assets;
  const send = srv.send;
  try {
    const first = await apiVersion(send, login);
    expect(await apiVersion(send, login)).toBe(first);
    expect(await shell(send, login)).toBe(first);
    await firstEvent(send, login);

    write("app.mjs", "export const one=2");
    const edited = await apiVersion(send, login);
    expect(edited).not.toBe(first);
    expect(await shell(send, login)).toBe(edited);
    await firstEvent(send, login);

    write("new-view.mjs", "export const next=1");
    const added = await apiVersion(send, login);
    expect(added).not.toBe(edited);
    // A file the server does not give is not part of the version.
    write("notes.txt", "private");
    write("draft.mjs.0d1f.tmp", "half written");
    expect(await apiVersion(send, login)).toBe(added);
    rmSync(join(assets, "new-view.mjs"));
    expect(await apiVersion(send, login)).toBe(edited);
    write("index.html", '<body data-web-version="{{web_version}}" class="new">');
    const shellEdited = await apiVersion(send, login);
    expect(shellEdited).not.toBe(edited);

    // While the web build replaces the directory, answers keep the last
    // known version instead of going without one.
    const moved = `${assets}-moved`;
    renameSync(assets, moved);
    expect(header(await send("/v1/no-such-route"))).toBe(shellEdited);
    expect(await apiVersion(send, login)).toBe(shellEdited);
    await firstEvent(send, login);
    renameSync(moved, assets);
    expect(await apiVersion(send, login)).toBe(shellEdited);

    // The same files give the same version, also read afresh elsewhere.
    for (const name of ["index.html", "app.mjs"])
      copyFileSync(join(assets, name), join(twin, name));
    const other = router({ ...srv.state, config: { ...srv.state.config, web_assets: twin } });
    const viaTwin: Send = (path, init = {}) => Promise.resolve(other.request(path, init));
    expect(await apiVersion(viaTwin, login)).toBe(shellEdited);
  } finally {
    rmSync(assets, { recursive: true, force: true });
    rmSync(twin, { recursive: true, force: true });
  }
});

test("live files and validators follow successive edits", async () => {
  const srv = testServer();
  const assets = mkdtempSync(join(tmpdir(), "hmu-web-dev-"));
  const outside = mkdtempSync(join(tmpdir(), "hmu-web-outside-"));
  const [account, login] = signedIn(srv, "developer");
  const recovery = srv.browserLogin(account.id, "recovery");
  srv.state.config.web_assets = assets;
  const get = (path: string, headers: Record<string, string> = {}) =>
    srv.send(path, { headers, redirect: "manual" });
  try {
    expect((await get("/app/board")).status).toBe(303);
    const r = await get("/app/board", { cookie: recovery.cookie });
    expect(r.headers.get("location")).toBe("/recover");
    let previous = "";
    for (const version of ["first", "other", "third"]) {
      writeFileSync(join(assets, "app.mjs"), version);
      writeFileSync(join(assets, "index.html"), `${version} {{csrf_cookie}} {{account}}`);
      const a = await get("/assets/work/app.mjs", { "If-None-Match": previous });
      expect(a.status).toBe(200);
      expect(a.headers.get("content-type")).toBe("text/javascript");
      expect(a.headers.get("cache-control")).toBe("no-cache");
      expect(a.headers.get("x-content-type-options")).toBe("nosniff");
      const tag = String(a.headers.get("etag"));
      expect(tag).not.toBe(previous);
      expect(await a.text()).toBe(version);
      const cached = await get("/assets/work/app.mjs", { "If-None-Match": `W/${tag}` });
      expect(cached.status).toBe(304);
      expect(cached.headers.get("etag")).toBe(tag);
      expect((await cached.arrayBuffer()).byteLength).toBe(0);
      previous = tag;
      const page = await get("/app/board", { cookie: login.cookie });
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(page.headers.get("referrer-policy")).toBe("no-referrer");
      expect(String(page.headers.get("content-security-policy"))).toContain("default-src 'none'");
      expect(await page.text()).toBe(`${version} hmu_csrf ${account.id}`);
    }
    writeFileSync(join(assets, "new-view.mjs"), "export const next=1");
    expect(await (await get("/assets/work/new-view.mjs")).text()).toBe("export const next=1");
    writeFileSync(join(outside, "outside.txt"), "test fixture");
    symlinkSync(join(outside, "outside.txt"), join(assets, "linked.mjs"));
    expect((await get("/assets/work/linked.mjs")).status).toBe(404);
    writeFileSync(join(assets, "private.txt"), "private");
    for (const name of ["private.txt", "index.html", "work.css", "%2e%2e%2fprivate.txt"]) {
      expect([name, (await get(`/assets/work/${name}`)).status]).toEqual([name, 404]);
    }
    rmSync(join(assets, "app.mjs"));
    expect((await get("/assets/work/app.mjs", { "If-None-Match": "*" })).status).toBe(404);
  } finally {
    rmSync(assets, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
