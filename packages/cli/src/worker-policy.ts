/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's machine-local policy (crates/hmu/src/worker_policy.rs and
// worker_trust.rs): the recipes (server role/recipe labels can only choose
// these), the repository boundaries (trusted folders and Git host
// namespaces), the check templates, and the commands of catalog agents the
// owner allowed. `<config>/worker/policy.json`.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { files } from "@hitmeup/client";
import { type Agent, canonicalJson, commandDigest } from "@hitmeup/proto";
import { z } from "zod";
import { lock } from "./lock.ts";
import { persist, prepare, stateDir } from "./worker-state.ts";

export const ROLES = ["shape", "build", "review", "queue", "chat"] as const;
export const Role = z.enum(ROLES);
export type Role = z.infer<typeof Role>;

/** A recipe's tool or model label: anything that is not a string reads as empty. */
const label = z.unknown().transform((v) => (typeof v === "string" ? v : ""));

export const Recipe = z.strictObject({
  /** Read only by the migration into the catalog. */
  tool: label.optional().transform((v) => v ?? ""),
  model: label.optional().transform((v) => v ?? ""),
  family: z.string(),
  /** Path of an existing local policy; never a server-provided path. */
  source: z.string(),
  /** Used to keep legacy state folders, never provider authentication. */
  address: z.string(),
});
export type Recipe = z.infer<typeof Recipe>;

export const Template = z.strictObject({
  checks: z.array(z.array(z.string())),
  timeout_s: z.number().int(),
});
export type Template = z.infer<typeof Template>;

export const Namespace = z.strictObject({ host: z.string(), namespace: z.string() });
export type Namespace = z.infer<typeof Namespace>;

export const Trust = z.strictObject({
  folders: z.array(z.string()).default(() => []),
  namespaces: z.array(Namespace).default(() => []),
  /** Agent name → the digest of the one command the owner allowed for it. */
  agents: z.record(z.string(), z.string()).default(() => ({})),
  /** Allowed agents the server was not told of yet, with the command revision shown (0: not known). */
  unreported: z.record(z.string(), z.number().int()).default(() => ({})),
  /** Project name (lower case) → the digest of the argv set of its deploy rule the owner approved. */
  deploy: z.record(z.string(), z.string()).default(() => ({})),
});
export type Trust = z.infer<typeof Trust>;

export const Policy = z.strictObject({
  recipes: z.partialRecord(Role, Recipe).default(() => ({})),
  named: z.partialRecord(Role, z.record(z.string(), Recipe)).default(() => ({})),
  trust: Trust.default(() => ({
    folders: [],
    namespaces: [],
    agents: {},
    unreported: {},
    deploy: {},
  })),
  templates: z.record(z.string(), Template).default(() => ({})),
});
export type Policy = z.infer<typeof Policy>;

/** A recipe, template or role name: 1..100 ASCII letters, digits, `_` or `-`. */
export function checkName(s: string): void {
  if (s === "" || s.length > 100 || !/^[A-Za-z0-9_-]+$/.test(s)) {
    throw new Error("Names need 1..100 ASCII letters, digits, underscores or hyphens.");
  }
}

export function templateError(t: Template): string | undefined {
  const bad =
    t.timeout_s < 1 ||
    t.timeout_s > 86400 ||
    t.checks.length > 64 ||
    t.checks.some((c) => c.length === 0 || c[0] === "" || c.some((x) => x.includes("\0")));
  return bad ? "A template needs 0..64 argument-vector checks and timeout_s 1..86400." : undefined;
}

export const templateDigest = (t: Template) =>
  createHash("sha256")
    .update(canonicalJson({ checks: t.checks, timeout_s: t.timeout_s }))
    .digest("hex");

/** Every recipe of the policy. */
export const allRecipes = (p: Policy) =>
  [
    ...Object.values(p.recipes),
    ...Object.values(p.named).flatMap((m) => Object.values(m ?? {})),
  ].filter((r): r is Recipe => r !== undefined);

export function loadPolicy(config: string): Policy {
  const raw = files.loadJson(stateDir(config), "policy.json");
  const p = Policy.parse(raw ?? {});
  for (const r of allRecipes(p)) checkName(r.family);
  for (const [n, t] of Object.entries(p.templates)) {
    checkName(n);
    const why = templateError(t);
    if (why !== undefined) throw new Error(why);
  }
  return p;
}

/** The policy as the Rust worker writes it: empty agent maps left out, labels only when set. */
function wire(p: Policy): unknown {
  const recipe = (r: Recipe) => ({
    ...(r.tool !== "" ? { tool: r.tool } : {}),
    ...(r.model !== "" ? { model: r.model } : {}),
    family: r.family,
    source: r.source,
    address: r.address,
  });
  const map = <T, U>(m: Partial<Record<string, T>>, f: (t: T) => U) =>
    Object.fromEntries(Object.entries(m).flatMap(([k, v]) => (v === undefined ? [] : [[k, f(v)]])));
  const trust: Record<string, unknown> = {
    folders: p.trust.folders,
    namespaces: p.trust.namespaces,
  };
  if (Object.keys(p.trust.agents).length > 0) trust.agents = p.trust.agents;
  if (Object.keys(p.trust.unreported).length > 0) trust.unreported = p.trust.unreported;
  if (Object.keys(p.trust.deploy).length > 0) trust.deploy = p.trust.deploy;
  return {
    recipes: map(p.recipes, recipe),
    named: map(p.named, (m) => map(m, recipe)),
    trust,
    templates: p.templates,
  };
}

export const savePolicy = (config: string, p: Policy) =>
  persist(config, "policy.json", JSON.stringify(wire(p), null, 2));

/** Change the policy as it is on disk now, under its own lock; written only when `f` changed it. */
export async function updatePolicy<T>(config: string, f: (p: Policy) => T): Promise<T> {
  const d = prepare(config);
  using _ = await lock(`${d}/policy.lock`);
  const p = loadPolicy(config);
  const before = JSON.stringify(wire(p));
  const out = f(p);
  if (JSON.stringify(wire(p)) !== before) savePolicy(config, p);
  return out;
}

/** The recipe of `role` named `name` (the role's own name: its default). */
export function recipeOf(p: Policy, role: Role, name: string): Recipe {
  const r = name === role ? p.recipes[role] : p.named[role]?.[name];
  if (r === undefined) throw new Error("No explicitly imported local recipe for this role/name.");
  return r;
}

/** What the machine offers, for the server: each recipe by role and name with its family, and the templates. */
export function report(p: Policy): Record<string, unknown> {
  const recipes: unknown[] = [];
  for (const role of ROLES) {
    const r = p.recipes[role];
    if (r !== undefined) recipes.push({ role, recipe: role, family: r.family });
  }
  for (const role of ROLES) {
    for (const [name, r] of Object.entries(p.named[role] ?? {}).sort(([a], [b]) =>
      a < b ? -1 : 1,
    )) {
      recipes.push({ role, recipe: name, family: r.family });
    }
  }
  const templates = Object.entries(p.templates)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, t]) => ({
      name,
      checks: t.checks,
      timeout_s: t.timeout_s,
      digest: templateDigest(t),
    }));
  return { recipes, templates, slot: 1 };
}

// Trust.

/** A Git host namespace the owner trusts: a canonical host, literal path components. */
export function namespace(host: string, ns: string): Namespace {
  const h = host.toLowerCase();
  if (h === "" || h.startsWith(".") || h.endsWith(".") || !/^[a-z0-9.-]+$/.test(h)) {
    throw new Error("Use a canonical Git host name without scheme, port or credentials.");
  }
  components(ns);
  return { host: h, namespace: ns };
}

function components(path: string): void {
  if (
    path === "" ||
    path.split("/").some((p) => p === "" || p === "." || p === ".." || !/^[A-Za-z0-9._-]+$/.test(p))
  ) {
    throw new Error(
      "Git namespace paths need nonempty literal components, without traversal or escapes.",
    );
  }
}

/** The host and the repository path of a Git address. */
export function gitNamespace(url: string): [string, string] {
  let host: string;
  let path: string;
  if (url.startsWith("git@")) {
    const rest = url.slice(4);
    const i = rest.indexOf(":");
    if (i < 0) throw new Error("Expected git@host:namespace/repo.");
    host = rest.slice(0, i).toLowerCase();
    path = rest.slice(i + 1);
  } else {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error("Expected HTTPS, SSH, or a canonical local repository path.");
    }
    const scheme = u.protocol.slice(0, -1);
    if (
      !["https", "ssh"].includes(scheme) ||
      u.password !== "" ||
      (u.username !== "" && !(scheme === "ssh" && u.username === "git")) ||
      u.search !== "" ||
      u.hash !== "" ||
      u.port !== ""
    ) {
      throw new Error("Git trust refuses credentials, extra ports, queries and fragments.");
    }
    if (u.hostname === "") throw new Error("Git URL has no host.");
    host = u.hostname.toLowerCase();
    path = u.pathname.replace(/^\/+/, "");
  }
  if (path.endsWith(".git")) path = path.slice(0, -4);
  components(path);
  const i = path.lastIndexOf("/");
  if (i < 0) throw new Error("Git repository needs a namespace.");
  if (path.slice(i + 1) === "") throw new Error("Git repository name is empty.");
  namespace(host, path.slice(0, i));
  return [host, path];
}

/** Allow `a`'s current command, and only it, as the server set it at `rev`; the recorded digest. */
export function approve(t: Trust, a: Agent, rev: number): string {
  const digest = commandDigest(a.command, a.name);
  t.agents[a.name] = digest;
  t.unreported[a.name] = rev;
  return digest;
}

/** The server knows that `name`'s command `digest` is allowed here. */
export function reported(t: Trust, name: string, digest: string): void {
  if (t.agents[name] === digest) delete t.unreported[name];
}

export function forgetAgent(t: Trust, name: string): void {
  delete t.agents[name];
  delete t.unreported[name];
}

/** Whether `a` may be launched here: its command now is the one the owner allowed. */
export const approved = (t: Trust, a: Agent) =>
  t.agents[a.name] === commandDigest(a.command, a.name);

/** Whether a repository address is inside the trusted folders or host namespaces; throws why not. */
export function allowRepo(t: Trust, url: string): void {
  let local: string | undefined;
  if (url.startsWith("file://")) {
    const p = url.slice(7);
    if (!p.startsWith("/") || /[?#%]/.test(p))
      throw new Error("Local repository URL must be an absolute literal path.");
    local = p;
  } else if (isAbsolute(url)) local = url;
  if (local !== undefined) {
    const canonical = realpathSync(local);
    const inside = t.folders.some((f) => {
      try {
        const root = realpathSync(f);
        return root === f && (canonical === root || canonical.startsWith(`${root}/`));
      } catch {
        return false;
      }
    });
    if (inside) return;
  } else {
    const [host, path] = gitNamespace(url);
    if (t.namespaces.some((n) => n.host === host && path.startsWith(`${n.namespace}/`))) return;
  }
  throw new Error("Repository is outside the locally trusted folder/host namespace.");
}
