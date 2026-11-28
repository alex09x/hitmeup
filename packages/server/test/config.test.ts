/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The configuration (hitmeup-server config.rs tests), the listen address,
// secrets (secret.rs tests) and `hmud init`.

import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, loadConfig, publicOrigin, sessionCookieName } from "../src/config.ts";
import { init } from "../src/init.ts";
import { splitListen } from "../src/listen.ts";
import {
  displayUserCode,
  hash,
  hashEq,
  newSecret,
  newUserCode,
  normalizeUserCode,
  rfc3339,
} from "../src/secret.ts";

const dir = () => mkdtempSync(join(tmpdir(), "hmud-cfg-"));

test("public origin rules", () => {
  for (const ok of [
    "http://localhost:8443",
    "http://127.0.0.1:9000/",
    "http://[::1]:8443",
    "https://hmu.lan",
    "https://hmu.example.com:8443/",
    "https://192.168.2.10",
  ]) {
    expect(() => publicOrigin(ok)).not.toThrow();
  }
  expect(publicOrigin("https://HMU.lan:443/")).toBe("https://hmu.lan");
  expect(publicOrigin("http://localhost:8443/")).toBe("http://localhost:8443");
  for (const bad of [
    "http://a-lan-host",
    "http://192.168.2.10:8443",
    "ftp://x",
    "https://user:pw@hmu.lan",
    "https://hmu.lan/hmu",
    "https://hmu.lan/?x=1",
    "https://hmu.lan/#f",
    "hmu.lan",
    "https://",
  ]) {
    expect(() => publicOrigin(bad)).toThrow();
  }
});

test("env over file over defaults", () => {
  const p = join(dir(), "hmud.yaml");
  writeFileSync(
    p,
    "listen: 0.0.0.0:9000\npublic_url: https://hmu.lan/\ntls: {mode: internal-ca}\n",
  );
  const c = loadConfig(p, (k) => (k === "HMUD_DATA_DIR" ? "/srv/hmu" : undefined));
  expect(c.listen).toBe("0.0.0.0:9000");
  expect(c.public_url).toBe("https://hmu.lan");
  expect(c.data_dir).toBe("/srv/hmu");
  expect(sessionCookieName(c)).toBe("__Host-hmu_session");
  expect(loadConfig(null, () => undefined)).toEqual({ ...DEFAULT_CONFIG, egress_allow: [] });
  expect(() =>
    loadConfig(null, (k) => (k === "HMUD_PUBLIC_URL" ? "ftp://x" : undefined)),
  ).toThrow();
  expect(
    loadConfig(null, (k) => (k === "HMUD_EGRESS_ALLOW" ? " 192.168.2.0/24, ,::1 " : undefined))
      .egress_allow,
  ).toEqual(["192.168.2.0/24", "::1"]);
  expect(() => loadConfig(null, (k) => (k === "HMUD_EGRESS_ALLOW" ? "nope" : undefined))).toThrow(
    "egress_allow",
  );
});

test("the listen address", () => {
  expect(splitListen("127.0.0.1:8443")).toEqual({ hostname: "127.0.0.1", port: 8443 });
  expect(splitListen("[::1]:0")).toEqual({ hostname: "::1", port: 0 });
  for (const bad of ["8443", ":8443", "host:x", "::1:80", "h:70000"])
    expect(() => splitListen(bad)).toThrow();
});

test("secrets, codes and times", () => {
  const s = newSecret();
  expect(s.length).toBe(43);
  expect(s).not.toBe(newSecret());
  expect(hashEq(hash(s), hash(s))).toBe(true);
  expect(hashEq(hash(s), hash("x"))).toBe(false);
  const c = newUserCode();
  expect(c).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  expect(normalizeUserCode("abcd-efgh")).toBe("ABCDEFGH");
  expect(displayUserCode("ABCDEFGH")).toBe("ABCD-EFGH");
  expect(rfc3339(0)).toBe("1970-01-01T00:00:00Z");
  expect(rfc3339(1_500)).toBe("1970-01-01T00:00:01.5Z");
});

test("init makes one setup link until the server has an owner", () => {
  const c = { ...DEFAULT_CONFIG, egress_allow: [], data_dir: join(dir(), "data") };
  const out = init(c, 1_000);
  if (out.kind !== "setup_link") throw new Error(out.kind);
  expect(out.link).toMatch(/^http:\/\/localhost:8443\/setup\/[A-Za-z0-9_-]{43}$/);
});
