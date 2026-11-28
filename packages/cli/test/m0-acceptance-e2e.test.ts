/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Process-level M0 acceptance (crates/hmu/tests/m0_acceptance.rs and
// common/m0_process.rs): the real `hmud init`, then the owner's passkey,
// then real `hmu` processes sign in, read whoami and devices, revoke, and
// meet the server again after a restart. No account, credential or session
// is written through store fixtures.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manualClock } from "@hitmeup/server/src/clock.ts";
import { rpId } from "@hitmeup/server/src/config.ts";
import { startTestHmud, type TestHmud } from "@hitmeup/server/src/testing.ts";
import { create, get, softKey } from "@hitmeup/server/test/authenticator.ts";

// Process tests run real commands and servers.
setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const HMU = join(import.meta.dir, "../src/main.ts");
const HMUD = join(import.meta.dir, "../../server/src/main.ts");

/** A tiny browser: a cookie jar and the CSRF double submit, as auth.js does. */
class Browser {
  readonly jar = new Map<string, string>();
  async post(srv: TestHmud, path: string, body: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "),
    };
    const csrf = this.jar.get("hmu_csrf");
    if (csrf !== undefined) headers["Hmu-CSRF"] = csrf;
    const r = await fetch(`${srv.url}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    for (const s of r.headers.getSetCookie()) {
      const pair = s.split(";")[0] ?? "";
      const eq = pair.indexOf("=");
      const [k, v] = [pair.slice(0, eq), pair.slice(eq + 1)];
      if (v === "" || s.includes("Max-Age=0")) this.jar.delete(k);
      else this.jar.set(k, v);
    }
    return r;
  }
}

async function accepted(r: Response): Promise<Json> {
  expect(r.ok).toBe(true);
  return (await r.json()) as Json;
}

async function setupAndSignIn(srv: TestHmud, token: string): Promise<[Browser, string]> {
  const origin = srv.state.config.public_url;
  const b = new Browser();
  const key = softKey();
  let begin = await accepted(
    await b.post(srv, `/v1/setup/${token}/passkey/begin`, { username: "cli-acceptance" }),
  );
  const created = await accepted(
    await b.post(srv, `/v1/setup/${token}/passkey/finish`, {
      ceremony_id: begin.ceremony_id,
      credential: create(key, begin.options as Json, origin),
    }),
  );
  expect((created.recovery_codes as unknown[]).length).toBe(10);
  const account = String((created.account as Json).id);
  expect((await b.post(srv, "/v1/auth/logout", {})).status).toBe(204);
  begin = await accepted(
    await b.post(srv, "/v1/auth/passkey/begin", { username: "cli-acceptance" }),
  );
  const signedIn = await accepted(
    await b.post(srv, "/v1/auth/passkey/finish", {
      ceremony_id: begin.ceremony_id,
      credential: get(key, begin.options as Json, origin, rpId(srv.state.config)),
    }),
  );
  expect((signedIn.account as Json).id).toBe(account);
  return [b, account];
}

/** A real hmu process with its own config dir and none of the HMU_* login variables. */
function command(config: string, args: string[], extra: Record<string, string> = {}) {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const k of ["HMU_SERVER", "HMU_TOKEN", "HMU_CA_FILE"]) delete env[k];
  return Bun.spawn([process.execPath, HMU, ...args], {
    env: { ...env, HMU_CONFIG_DIR: config, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Run hmu to its end: its stdout, after checking the exit code. Its output is not shown: login lines carry codes. */
async function output(child: ReturnType<typeof command>, expected: number): Promise<string> {
  const [code, out] = await Promise.all([
    child.exited,
    new Response(child.stdout as ReadableStream).text(),
  ]);
  expect(code).toBe(expected);
  return out;
}

/** `hmu --json login` in a real process, approved by the browser from the link it prints. */
async function login(srv: TestHmud, b: Browser, config: string, name: string): Promise<void> {
  const child = command(config, [
    "--json",
    "login",
    "--server",
    srv.url,
    "--no-browser",
    "--name",
    name,
  ]);
  try {
    const reader = (child.stderr as ReadableStream<Uint8Array>).getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("login prompt missing");
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const link = text.split(/\s+/).find((s) => s.startsWith("http://")) ?? "";
    const url = new URL(link);
    expect(url.origin).toBe(new URL(srv.state.config.public_url).origin);
    const r = await b.post(srv, "/v1/auth/device/decision", {
      user_code: url.searchParams.get("code"),
      decision: "approve",
    });
    expect(r.status).toBe(204);
    const v = JSON.parse(await output(child, 0)) as Json;
    expect((v.device as Json).name).toBe(name);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

test("M0 from the command line: bootstrap, login, whoami, revoke and restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hmu-m0-"));
  const serverDir = join(dir, "server");
  const clientDir = join(dir, "client");
  const controlDir = join(dir, "control");
  try {
    const init = Bun.spawnSync([process.execPath, HMUD, "init"], {
      env: { ...process.env, HMUD_DATA_DIR: serverDir, HMUD_PUBLIC_URL: "http://localhost:8443" },
      stderr: "pipe",
    });
    expect(init.exitCode).toBe(0);
    const link = init.stdout
      .toString()
      .split("\n")
      .find((l) => l.startsWith("http://localhost:8443/setup/"));
    if (link === undefined) throw new Error("no setup link");
    const token = link.slice(link.lastIndexOf("/") + 1);
    const clock = manualClock();
    let srv = startTestHmud({ dataDir: serverDir, clock, localhost: true });
    const [b, account] = await setupAndSignIn(srv, token);

    await login(srv, b, clientDir, "revocation-target");
    const me = (JSON.parse(await output(command(clientDir, ["--json", "whoami"]), 0)) as Json)
      .me as Json;
    expect((me.account as Json).id).toBe(account);
    const device = String((me.device as Json).id);
    expect((me.device as Json).current).toBe(true);
    const devices = JSON.parse(await output(command(clientDir, ["--json", "devices"]), 0)) as Json;
    expect((devices.items as Json[]).some((d) => d.id === device)).toBe(true);
    const saved = JSON.parse(readFileSync(join(clientDir, "credentials.json"), "utf8")) as Json;

    await login(srv, b, controlDir, "healthy-control");
    const controlMe = (
      JSON.parse(await output(command(controlDir, ["--json", "whoami"]), 0)) as Json
    ).me as Json;
    const controlDevice = String((controlMe.device as Json).id);
    const control = JSON.parse(readFileSync(join(controlDir, "credentials.json"), "utf8")) as Json;
    await output(command(controlDir, ["devices", "revoke", device]), 0);
    await output(command(clientDir, ["whoami"]), 3);
    await srv.stop();

    srv = startTestHmud({ dataDir: serverDir, clock, localhost: true });
    try {
      // The port changes on restart. Explicit env credentials reach the
      // restarted server without rewriting either saved credential file.
      await output(
        command(clientDir, ["whoami"], { HMU_SERVER: srv.url, HMU_TOKEN: String(saved.token) }),
        3,
      );
      const again = JSON.parse(
        await output(
          command(controlDir, ["--json", "whoami"], {
            HMU_SERVER: srv.url,
            HMU_TOKEN: String(control.token),
          }),
          0,
        ),
      ) as Json;
      expect([
        ((again.me as Json).account as Json).id,
        ((again.me as Json).device as Json).id,
      ]).toEqual([account, controlDevice]);
    } finally {
      await srv.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
