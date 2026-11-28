/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What is set before a Run (crates/hmu/src/runner_cmd.rs and
// work_cmd/delegation.rs): `hmu repo`, `profile` and `runner allow|revoke|
// list`, which owners and admins set (the server refuses anyone else), and
// `hmu delegation`, work over an approved peer link.

import { admin, messages, segment } from "@hitmeup/client";
import type { Env } from "./env.ts";
import { call, fail } from "./failure.ts";
import { printJson } from "./io.ts";
import { at, type Json, list, maybeStr, shown, str } from "./json.ts";
import { project, type Scope } from "./messages.ts";
import { arg, line, pad } from "./msgfmt.ts";

const usage = (why: string) => fail("client.usage", why);
const show = (env: Env, s: Scope, v: Json, text: string) =>
  s.json ? printJson(env, v) : env.out(text);
const t = (v: Json, k: string) => line(str(v, k), 300);
const base = (env: Env, s: Scope) => `/v1/projects/${segment(project(s, env))}`;
const get = (s: Scope, path: string) => call(messages.getJson(s.client, path));
const put = (s: Scope, path: string, body: unknown) => call(admin.putJson(s.client, path, body));

/** What a profile with no check commands shows in their place. */
export const NO_CHECKS = "    no checks: the builder and the reviewer run the tests\n";

/** A profile's commands, one per line, each argument quoted whole. */
function commands(p: Json): string {
  const checks = list(p, "checks");
  if (checks.length === 0) return NO_CHECKS;
  return checks
    .map(
      (c) =>
        `    ${(Array.isArray(c) ? c : []).map((a) => arg(typeof a === "string" ? a : "")).join(" ")}\n`,
    )
    .join("");
}

export const profileText = (p: Json) =>
  `profile ${t(p, "name")} revision ${shown(at(p, "rev"))} for repository ${t(p, "repo")} (each command at most ${shown(at(p, "timeout_s"))} s)\n${commands(p)}  digest ${t(p, "sha256")}\n`;

export async function repoSet(
  env: Env,
  s: Scope,
  name: string,
  o: { url: string; base: string; authorName?: string; authorEmail?: string },
) {
  if ((o.authorName === undefined) !== (o.authorEmail === undefined)) {
    throw usage("--author-name and --author-email go together");
  }
  const author = o.authorName === undefined ? null : { name: o.authorName, email: o.authorEmail };
  const v = await put(s, `${base(env, s)}/repos/${segment(name)}`, {
    url: o.url,
    base: o.base,
    author,
  });
  show(env, s, v, `repository ${t(v, "name")} is ${t(v, "url")} (base ${t(v, "base")})\n`);
}

export async function repoList(env: Env, s: Scope) {
  const v = await get(s, `${base(env, s)}/repos`);
  const rows = list(v, "items").map(
    (r) => `${pad(t(r, "name"), 16)} ${t(r, "url")}  (base ${t(r, "base")})\n`,
  );
  show(env, s, v, rows.length === 0 ? "no repositories\n" : rows.join(""));
}

export interface ProfileSet {
  repo: string;
  check?: string[];
  checkJson?: string[];
  checks: boolean;
  timeoutS?: number;
}

export async function profileSet(env: Env, s: Scope, name: string, o: ProfileSet) {
  const given = (o.check ?? []).length + (o.checkJson ?? []).length;
  if (!o.checks && given > 0) throw usage("--no-checks excludes --check and --check-json");
  if ((o.check ?? []).length > 0 && (o.checkJson ?? []).length > 0) {
    throw usage("--check and --check-json exclude each other");
  }
  const argvs: string[][] = (o.check ?? []).map((c) => c.split(/\s+/u).filter(Boolean));
  for (const raw of o.checkJson ?? []) {
    let argv: unknown;
    try {
      argv = JSON.parse(raw);
    } catch (e) {
      throw usage(`--check-json is a JSON list of strings: ${(e as Error).message}`);
    }
    if (!Array.isArray(argv) || !argv.every((a) => typeof a === "string")) {
      throw usage("--check-json is a JSON list of strings");
    }
    argvs.push(argv);
  }
  if (argvs.length === 0 && o.checks)
    throw usage("give at least one --check or --check-json, or --no-checks");
  const body = { repo: o.repo, checks: argvs, timeout_s: o.timeoutS ?? null };
  const v = await put(s, `${base(env, s)}/profiles/${segment(name)}`, body);
  show(env, s, v, profileText(v));
}

export async function profileShow(env: Env, s: Scope, name: string) {
  const v = await get(s, `${base(env, s)}/profiles/${segment(name)}`);
  show(env, s, v, profileText(v));
}

export async function profileList(env: Env, s: Scope) {
  const v = await get(s, `${base(env, s)}/profiles`);
  const text = list(v, "items").map(profileText).join("");
  show(env, s, v, text === "" ? "no profiles\n" : text);
}

export async function runnerAllow(
  env: Env,
  s: Scope,
  agent: string,
  device: string,
  family?: string,
) {
  const path = `${base(env, s)}/runners/${segment(agent)}/${segment(device)}`;
  const v = await put(s, path, { family: family ?? null });
  show(env, s, v, `device ${t(v, "device_id")} (${t(v, "device")}) of @${t(v, "agent")} may run\n`);
}

export async function runnerRevoke(env: Env, s: Scope, agent: string, device: string) {
  const path = `${base(env, s)}/runners/${segment(agent)}/${segment(device)}`;
  const v = await call(admin.deleteJson(s.client, path));
  const text =
    at(v, "revoked") === true
      ? `device ${device} of @${agent} may not run any more\n`
      : `device ${device} of @${agent} was not allowed to run\n`;
  show(env, s, v, text);
}

export async function runnerList(env: Env, s: Scope) {
  const v = await get(s, `${base(env, s)}/runners`);
  const rows = list(v, "items").map(
    (r) => `@${pad(t(r, "agent"), 16)} ${t(r, "device_id")} (${t(r, "device")})\n`,
  );
  show(env, s, v, rows.length === 0 ? "no runners\n" : rows.join(""));
}

/** One delegation, mapping or moved Ticket as text. */
function delegationItem(v: Json): string {
  const f = (k: string) => line(str(v, k), 120);
  if (typeof at(v, "id") === "string") {
    const revision =
      v !== null && typeof v === "object" && "request_rev" in v
        ? at(v, "request_rev")
        : at(v, "if_rev");
    const reason = maybeStr(v, "reason");
    return `${f("id")} ${f("direction")} ${f("peer")} ${f("state")} ${f("request")} ${f("ticket")} generation ${shown(at(v, "generation"))} revision ${shown(revision)}${reason === undefined ? "" : ` — ${line(reason, 500)}`}\n`;
  }
  if (typeof at(v, "mapping") === "string") {
    return `Mapping ${f("mapping")} for ${f("peer")} uses ${f("repo")} in #${f("group")}.\n`;
  }
  return `${f("ticket")} is ${f("state")}.\n`;
}

/** Run one delegation call and print what it answered. */
export async function delegation(env: Env, s: Scope, what: (root: string) => Promise<Json>) {
  const v = await call(what(`${base(env, s)}/delegations`));
  const items = at(v, "items");
  let text = Array.isArray(items) ? items.map(delegationItem).join("") : delegationItem(v);
  if (Array.isArray(items) && items.length === 0) text = "No delegations.\n";
  show(env, s, v, text);
}
