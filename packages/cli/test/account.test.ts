/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The account commands in-process against a local server: login saves the
// login and retires the one it replaces, whoami and devices print, logout
// forgets, and failures give their exit status and --json error.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { creds, type Env, EXIT_AUTH, EXIT_OK, EXIT_USAGE, run } from "../src/index.ts";

let next = 1;
const live = new Set<string>();
const revoked: string[] = [];
const account = { id: "A1", username: "alex", display_name: "Alex", created_at: "t" };
const device = (id: string, current = true) => ({
  id,
  name: "laptop",
  client: "hmu/0.1.0",
  kind: "cli",
  created_at: "t",
  last_seen_at: null,
  current,
});
const err = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    const token = req.headers.get("Authorization")?.replace(/^Bearer /, "");
    if (u.pathname === "/v1/auth/device") {
      return Response.json({
        device_code: "dc",
        user_code: "ABCD-EFGH",
        verification_url: `http://127.0.0.1/approve`,
        interval_s: 1,
        expires_in_s: 600,
      });
    }
    if (u.pathname === "/v1/auth/device/token") {
      const id = `D${next++}`;
      live.add(`t-${id}`);
      return Response.json({ token: `t-${id}`, device: device(id), account });
    }
    if (!token || !live.has(token)) return err(401, "auth.invalid", "Unknown token.");
    if (u.pathname === "/v1/me")
      return Response.json({ account, device: device(token.slice(2)), projects: [] });
    if (u.pathname === "/v1/me/devices")
      return Response.json({ items: [device(token.slice(2)), device("D0", false)] });
    if (req.method === "DELETE" && u.pathname.startsWith("/v1/me/devices/")) {
      const id = u.pathname.split("/").at(-1) as string;
      revoked.push(id);
      live.delete(`t-${id}`);
      return new Response(null, { status: 204 });
    }
    return err(404, "request.not_found", "No such route.");
  },
});
afterAll(() => server.stop(true));
const origin = `http://127.0.0.1:${server.port}`;

let out = "";
let errText = "";
let opened: string[] = [];
let vars: Record<string, string> = {};
const env = (): Env => ({
  configDir: dir,
  out: (s) => {
    out += s;
  },
  err: (s) => {
    errText += s;
  },
  write: (b) => {
    out += new TextDecoder().decode(b);
  },
  var: (k) => vars[k],
  openUrl: (u) => {
    opened.push(u);
    return false;
  },
  sleep: async () => {},
  hostname: "laptop",
  prompt: () => undefined,
  now: () => 0,
});
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmu-cli-"));
  out = "";
  errText = "";
  opened = [];
  vars = {};
});
const hmu = (...args: string[]) => run(args, env());

describe("account commands", () => {
  test("login saves the login owner-only, and a second login retires the first device", async () => {
    expect(await hmu("login", "--server", origin)).toBe(EXIT_OK);
    expect(errText).toContain("check that the code is ABCD-EFGH");
    expect(errText).toContain("Could not open a browser");
    const first = creds.load(dir);
    expect(first).toMatchObject({ server: origin, username: "alex" });
    expect(statSync(join(dir, "credentials.json")).mode & 0o777).toBe(0o600);
    out = "";
    expect(await hmu("login", "--no-browser", "--json")).toBe(EXIT_OK);
    const reply = JSON.parse(out) as { revoked_previous: string };
    expect(reply.revoked_previous).toBe(first?.device_id as string);
    expect(revoked).toContain(first?.device_id as string);
    expect(opened.length).toBe(1);
  });

  test("whoami and devices print text and JSON", async () => {
    await hmu("login", "--server", origin, "--no-browser");
    out = "";
    expect(await hmu("whoami")).toBe(EXIT_OK);
    expect(out).toMatch(
      /^alex \(Alex\) on http:\/\/127\.0\.0\.1:\d+\ndevice: laptop \[cli\] D\d+\nprojects: none\n$/,
    );
    out = "";
    await hmu("devices");
    const lines = out.split("\n");
    expect(lines[0]).toBe("   ID  NAME    KIND  LAST SEEN");
    expect(lines[1]).toMatch(/^\* {2}D\d+ {2}laptop {2}cli {3}never$/);
    out = "";
    await hmu("devices", "--json");
    expect((JSON.parse(out) as { items: unknown[] }).items).toHaveLength(2);
  });

  test("logout revokes and forgets; then commands say to log in (exit 3)", async () => {
    await hmu("login", "--server", origin, "--no-browser");
    expect(await hmu("logout")).toBe(EXIT_OK);
    expect(creds.load(dir)).toBeUndefined();
    errText = "";
    expect(await hmu("whoami")).toBe(EXIT_AUTH);
    expect(errText).toBe("hmu: not logged in. Run `hmu login --server https://<your server>`.\n");
    out = "";
    expect(await hmu("whoami", "--json")).toBe(EXIT_AUTH);
    expect(JSON.parse(out)).toMatchObject({
      error: { code: "client.not_logged_in" },
      exit_code: 3,
    });
  });

  test("a revoked token is exit 3 with the server's error in --json", async () => {
    vars = { HMU_TOKEN: "t-gone", HMU_SERVER: origin };
    expect(await hmu("whoami", "--json")).toBe(EXIT_AUTH);
    expect(JSON.parse(out)).toMatchObject({
      error: { code: "auth.invalid", status: 401 },
      exit_code: 3,
    });
    expect(errText).toContain("the login is no longer valid");
  });

  test("a person's command refuses a selected agent; bad usage is exit 2", async () => {
    vars = { HMU_AS: "shop/bot" };
    expect(await hmu("whoami")).toBe(1);
    expect(errText).toContain("this is a person's command, and shop/bot is selected");
    expect(await hmu("frobnicate")).toBe(EXIT_USAGE);
    expect(await hmu("--help")).toBe(EXIT_OK);
    expect(out).toContain("Usage: hmu");
  });

  test("the config directory follows the environment", () => {
    expect(creds.defaultDir((k) => ({ HOME: "/home/a" })[k])).toBe("/home/a/.config/hmu");
    expect(creds.defaultDir((k) => ({ XDG_CONFIG_HOME: "/x" })[k])).toBe("/x/hmu");
    expect(creds.defaultDir((k) => ({ HMU_CONFIG_DIR: "/c", HOME: "/h" })[k])).toBe("/c");
  });
});
