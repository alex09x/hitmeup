/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmud` configuration (hitmeup-server config.rs): defaults, then the YAML
// file, then `HMUD_*` env.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseOrigin } from "@hitmeup/proto";
import { z } from "zod";
import { newEgress } from "./egress.ts";

/** Effective server configuration. */
export interface Config {
  /** Socket address to listen on. */
  listen: string;
  /** Origin users reach the server at; links and cookies derive from it. */
  public_url: string;
  /** Directory holding `server.db` and the project files. */
  data_dir: string;
  /** Optional directory containing live development web assets. */
  web_assets: string | null;
  /** Internal address ranges hmud may still send project-chosen requests to (webhooks). */
  egress_allow: string[];
}

export const DEFAULT_CONFIG: Readonly<Config> = Object.freeze({
  listen: "127.0.0.1:8443",
  public_url: "http://localhost:8443",
  data_dir: "./data",
  web_assets: null,
  egress_allow: [],
});

/** The keys this milestone reads; other keys in the file are ignored. */
const FileConfig = z.looseObject({
  listen: z.string().optional(),
  public_url: z.string().optional(),
  data_dir: z.string().optional(),
  web_assets: z.string().optional(),
  egress_allow: z.array(z.string()).optional(),
});

/**
 * Bun's YAML parser. Bun 1.4.5 has `Bun.YAML`; the pinned @types/bun
 * (1.2.21) does not declare it yet, hence this one typed access.
 */
const yamlParse = (text: string): unknown =>
  (Bun as unknown as { YAML: { parse(s: string): unknown } }).YAML.parse(text);

/** Load from an optional YAML file and an environment lookup. */
export function loadConfig(
  path: string | null,
  env: (key: string) => string | undefined = (k) => process.env[k],
): Config {
  const c: Config = { ...DEFAULT_CONFIG, egress_allow: [] };
  if (path !== null) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      throw new Error(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
    let yaml: unknown;
    try {
      yaml = yamlParse(text);
    } catch (e) {
      throw new Error(`invalid config ${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const parsed = FileConfig.safeParse(yaml ?? {});
    if (!parsed.success) throw new Error(`invalid config ${path}: ${parsed.error.message}`);
    const f = parsed.data;
    if (f.listen !== undefined) c.listen = f.listen;
    if (f.public_url !== undefined) c.public_url = f.public_url;
    if (f.data_dir !== undefined) c.data_dir = f.data_dir;
    if (f.egress_allow !== undefined) c.egress_allow = f.egress_allow;
    c.web_assets = f.web_assets ?? null;
  }
  const v = (k: string) => env(k);
  c.listen = v("HMUD_LISTEN") ?? c.listen;
  c.public_url = v("HMUD_PUBLIC_URL") ?? c.public_url;
  c.data_dir = v("HMUD_DATA_DIR") ?? c.data_dir;
  c.web_assets = v("HMUD_WEB_ASSETS") ?? c.web_assets;
  const allow = v("HMUD_EGRESS_ALLOW");
  if (allow !== undefined) {
    c.egress_allow = allow
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "");
  }
  try {
    newEgress(c.egress_allow);
  } catch (e) {
    throw new Error(`egress_allow: ${e instanceof Error ? e.message : String(e)}`);
  }
  c.public_url = publicOrigin(c.public_url);
  return c;
}

/** Path of `server.db`. */
export const serverDbPath = (c: Config) => join(c.data_dir, "server.db");

/** Whether the public origin is HTTPS (cookies get `Secure` and `__Host-`). */
export const isHttps = (c: Config) => c.public_url.startsWith("https://");

/** Browser session cookie name. `__Host-` needs `Secure`, so plain-HTTP development origins use a bare name. */
export const sessionCookieName = (c: Config) => (isHttps(c) ? "__Host-hmu_session" : "hmu_session");

/** Readable CSRF cookie (double submit: pages copy it into `Hmu-CSRF`). */
export const csrfCookieName = (c: Config) => (isHttps(c) ? "__Host-hmu_csrf" : "hmu_csrf");

/** Short-lived cookie binding a WebAuthn ceremony to one browser; its path is `/v1/auth`, so `__Secure-`. */
export const ceremonyCookieName = (c: Config) =>
  isHttps(c) ? "__Secure-hmu_ceremony" : "hmu_ceremony";

/** The host part of `public_url`: the WebAuthn relying-party id (an IPv6 host keeps its brackets, as Rust's url does). */
export function rpId(c: Config): string {
  try {
    return new URL(c.public_url).hostname || "localhost";
  } catch {
    return "localhost";
  }
}

/**
 * Validate `public_url` and return it as a bare origin. HTTPS is always
 * allowed; plain HTTP only for loopback development hosts (proto's
 * parseOrigin, the rule clients apply).
 */
export function publicOrigin(raw: string): string {
  try {
    return parseOrigin(raw);
  } catch (e) {
    throw new Error(`public_url: ${e instanceof Error ? e.message : String(e)}`);
  }
}
