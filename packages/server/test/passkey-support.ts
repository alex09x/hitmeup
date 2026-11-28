/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Passkey helpers of the tests (hitmeup-server tests/common/auth.rs and
// browser.rs): a fresh server with a setup link, a tiny browser (a cookie
// jar and the CSRF double submit, as auth.js), owner setup, passkey sign-in
// and device approval, all through the real endpoints with a software
// passkey.

import { expect } from "bun:test";
import { DEFAULT_CONFIG, rpId } from "../src/config.ts";
import { init } from "../src/init.ts";
import { create, get, type SoftKey, softKey } from "./authenticator.ts";
import { post, startLogin, type TestServer, tempDir, testServer } from "./support.ts";

type Json = Record<string, unknown>;

/** Cookies of one browser. */
export interface Browser {
  jar: Map<string, string>;
}

export const browser = (): Browser => ({ jar: new Map() });
export const copy = (b: Browser): Browser => ({ jar: new Map(b.jar) });

/** Apply a response's `Set-Cookie` headers. */
export function absorb(b: Browser, r: Response): void {
  for (const s of r.headers.getSetCookie()) {
    const semi = s.indexOf(";");
    const pair = semi < 0 ? s : s.slice(0, semi);
    const attrs = semi < 0 ? "" : s.slice(semi);
    const eq = pair.indexOf("=");
    const [k, v] = [pair.slice(0, eq), pair.slice(eq + 1)];
    if (v === "" || attrs.includes("Max-Age=0")) b.jar.delete(k);
    else b.jar.set(k, v);
  }
}

const cookie = (b: Browser) => [...b.jar].map(([k, v]) => `${k}=${v}`).join("; ");

/** POST JSON as auth.js does: version header, cookies, CSRF. */
export async function bpost(
  srv: TestServer,
  b: Browser,
  path: string,
  body: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Hmu-Version": "1",
    "content-type": "application/json",
    cookie: cookie(b),
  };
  const csrf = b.jar.get("hmu_csrf");
  if (csrf !== undefined) headers["hmu-csrf"] = csrf;
  const r = await srv.send(path, { method: "POST", headers, body: JSON.stringify(body) });
  absorb(b, r);
  return r;
}

/** GET a page with the browser's cookies, without following redirects. */
export const bget = (srv: TestServer, b: Browser, path: string) =>
  srv.send(path, { headers: { cookie: cookie(b) }, redirect: "manual" });

/** A 2xx reply's JSON (or null). */
export async function jsonOk(r: Response): Promise<Json> {
  const text = await r.text();
  if (r.status >= 300) throw new Error(`status ${r.status}: ${text}`);
  return text === "" ? {} : (JSON.parse(text) as Json);
}

/** The origin the software passkey signs for. */
export const origin = (srv: TestServer) => srv.publicUrl;

/** `hmud init` on a fresh folder and a server there: the server and the setup token. */
export function fresh(): [TestServer, string] {
  const dir = tempDir();
  const out = init({ ...DEFAULT_CONFIG, data_dir: dir }, Date.now());
  if (out.kind !== "setup_link") throw new Error("no setup link");
  const token = out.link.slice(out.link.lastIndexOf("/") + 1);
  return [testServer(dir), token];
}

/** `POST /v1/setup/{token}/passkey/begin`. */
export const setupBegin = (srv: TestServer, b: Browser, token: string, user: string) =>
  bpost(srv, b, `/v1/setup/${token}/passkey/begin`, { username: user });

/** Register `key` for the options of a `…/begin` reply: the finish body. */
export const register = (srv: TestServer, key: SoftKey, begin: Json) => ({
  ceremony_id: begin.ceremony_id,
  credential: create(key, begin.options as Json, origin(srv)),
});

/** Set up the owner `alex`: the signed-in browser, its passkey, the recovery codes. */
export async function setup(srv: TestServer, token: string): Promise<[Browser, SoftKey, string[]]> {
  const b = browser();
  const key = softKey();
  const begin = await jsonOk(await setupBegin(srv, b, token, "Alex"));
  const done = await jsonOk(
    await bpost(srv, b, `/v1/setup/${token}/passkey/finish`, register(srv, key, begin)),
  );
  expect((done.account as Json).username).toBe("alex");
  const codes = done.recovery_codes as string[];
  expect(codes.length).toBe(10);
  expect([b.jar.has("hmu_session"), b.jar.has("hmu_csrf"), b.jar.has("hmu_ceremony")]).toEqual([
    true,
    true,
    false,
  ]);
  return [b, key, codes];
}

/** The options and the assertion of a sign-in of `user` with `key`: the finish body. */
export async function assertion(
  srv: TestServer,
  b: Browser,
  key: SoftKey,
  user: string,
): Promise<Json> {
  const begin = await jsonOk(await bpost(srv, b, "/v1/auth/passkey/begin", { username: user }));
  const a = get(key, begin.options as Json, origin(srv), rpId(srv.state.config));
  return { ceremony_id: begin.ceremony_id, credential: a };
}

/** Sign `b` in as `user` with `key`; the finish reply. */
export const signIn = async (srv: TestServer, b: Browser, key: SoftKey, user: string) =>
  bpost(srv, b, "/v1/auth/passkey/finish", await assertion(srv, b, key, user));

/** Approve a fresh device code from `b`: the CLI token, or the error body. */
export async function approveCli(
  srv: TestServer,
  b: Browser,
): Promise<{ token: string } | { error: Json }> {
  const [dc, uc] = await startLogin(srv);
  const r = await bpost(srv, b, "/v1/auth/device/decision", { user_code: uc, decision: "approve" });
  if (r.status !== 204) return (await r.json()) as { error: Json };
  const v = await jsonOk(await post(srv, "/v1/auth/device/token", { device_code: dc }));
  return { token: String(v.token) };
}
