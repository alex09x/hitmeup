/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Approved team grants as ordinary role policies (crates/hmu/src/worker_install.rs,
// worker_refresh.rs and worker_legacy.rs). A grant's role becomes a policy
// file under `<config>/worker/roles/…`, made from the owner's local recipe
// (its command and provider removed: the role's agents are the catalog's),
// with the grant's repository and profile; an existing file is replaced by
// a different one only when the server's grant changed since the last pass.

import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { files } from "@hitmeup/client";
import { work } from "@hitmeup/proto";
import { z } from "zod";
import * as answers from "./host-answers.ts";
import { parseHostConfig } from "./host-config.ts";
import { parseQueuePolicy } from "./queue-policy.ts";
import { parseRunnerConfig } from "./runner-config.ts";
import { linkOf } from "./worker-folder.ts";
import { laneDir } from "./worker-lanes.ts";
import {
  allowRepo,
  checkName,
  type Policy,
  Role,
  recipeOf,
  templateError,
} from "./worker-policy.ts";
import { checkLegacy, retire } from "./worker-refresh.ts";
import { stripObsolete } from "./worker-scope.ts";
import { roleKey, sameSlot } from "./worker-slot-compare.ts";
import { type Binding, bind, type Machine, protectedPath, stateDir } from "./worker-state.ts";

export const Repo = z.object({
  name: z.string(),
  url: z.string(),
  base: z.string(),
  // A GitHub project: its link, the working folder on this machine and the landing mode.
  github: z.string().nullish(),
  folder: z.string().nullish(),
  landing: z.string().nullish(),
  // Whether this repository's GitHub issues become Requests (the poller reads them).
  issues_intake: z.boolean().nullish(),
});
export const Profile = z.object({
  name: z.string(),
  repo: z.string(),
  rev: z.number().int(),
  sha256: z.string(),
  checks: z.array(z.array(z.string())),
  timeout_s: z.number().int(),
});
export const RoleGrant = z.object({
  role: Role,
  recipe: z.string(),
  agent: z.string(),
  agent_id: z.string(),
  device_id: z.string(),
  family: z.string(),
});
export const Grant = z.object({
  project: z.string(),
  project_id: z.string(),
  group: z.string(),
  repo: Repo,
  profile: Profile,
  roles: z.array(RoleGrant),
});
export const InstallSlot = z.object({ grant: Grant, role: RoleGrant });
export type RoleGrant = z.infer<typeof RoleGrant>;
export type Grant = z.infer<typeof Grant>;
export type InstallSlot = z.infer<typeof InstallSlot>;

export const address = (s: InstallSlot) => `${s.grant.project}/${s.role.agent}`;
export const binding = (s: InstallSlot): Binding => ({
  project: s.grant.project,
  project_id: s.grant.project_id,
  agent: s.role.agent,
  agent_id: s.role.agent_id,
  device_id: s.role.device_id,
});

/** Whether role `r` of grant `g` may run here; throws why not. */
export function eligible(p: Policy, g: Grant, r: RoleGrant): void {
  for (const n of [
    g.project,
    g.project_id,
    g.group,
    g.repo.name,
    g.profile.name,
    r.agent,
    r.agent_id,
    r.device_id,
    r.recipe,
  ])
    checkName(n);
  if (g.repo.base === "" || g.repo.base.startsWith("-") || /[\n\r\0]/.test(g.repo.base))
    throw new Error("Invalid repository base.");
  if (recipeOf(p, r.role, r.recipe).family !== r.family)
    throw new Error("The grant does not select this role's fixed local recipe/family.");
  if (g.roles.filter((o) => o.role === r.role).length !== 1)
    throw new Error("A grant must name each role only once.");
  // The Queue is a separate principal and device, even with the machine's key.
  if (
    g.roles.some(
      (o) => o.role !== r.role && (o.agent_id === r.agent_id || o.device_id === r.device_id),
    )
  ) {
    throw new Error("Roles must have distinct native principals and devices.");
  }
  allowRepo(p.trust, g.repo.url);
  const digest = work.profileDigest(
    g.profile.name,
    g.profile.rev,
    g.profile.repo,
    g.profile.checks,
    g.profile.timeout_s,
  );
  if (g.profile.repo !== g.repo.name || g.profile.rev < 1 || digest !== g.profile.sha256)
    throw new Error("The project's profile does not match its own digest.");
  // A profile with no checks runs no command on this machine: nothing to trust. Any other must
  // be one of the owner's trusted local templates, check for check.
  if (g.profile.checks.length === 0) return;
  const t = p.templates[g.profile.name];
  if (t === undefined) throw new Error("No trusted local check template with this name.");
  const why = templateError(t);
  if (why !== undefined) throw new Error(why);
  if (
    JSON.stringify(t.checks) !== JSON.stringify(g.profile.checks) ||
    t.timeout_s !== g.profile.timeout_s
  ) {
    throw new Error("The project's profile differs from the independently trusted check template.");
  }
}

export const policyPath = (config: string, s: InstallSlot) =>
  join(
    stateDir(config),
    "roles",
    s.grant.project,
    s.role.role,
    s.role.agent_id,
    s.role.device_id,
    `${s.role.recipe}.json`,
  );

/** The role's state folder. */
export const roleState = (config: string, s: InstallSlot) =>
  join(config, "worker-state", s.grant.project, s.role.role, s.role.agent_id, s.role.device_id);

type Obj = Record<string, unknown>;

/** The role's policy as the recipe and the grant make it. */
export function desired(config: string, p: Policy, s: InstallSlot): Obj {
  eligible(p, s.grant, s.role);
  const recipe = recipeOf(p, s.role.role, s.role.recipe);
  const v = stripObsolete(JSON.parse(readFileSync(recipe.source, "utf8"))) as Obj;
  // The role's agents are the catalog's: the recipe's command and provider go first.
  delete v.command;
  delete v.provider;
  const oldId = v.agent_id;
  if (typeof oldId !== "string") throw new Error("Local policy has no agent id.");
  const text = JSON.stringify(v);
  if (s.role.role === "chat") parseHostConfig(recipe.source, text, oldId, false);
  else if (s.role.role === "queue") parseQueuePolicy(recipe.source, text, oldId);
  else parseRunnerConfig(recipe.source, text, oldId, false);
  v.agent_id = s.role.agent_id;
  const g = s.grant;
  const profiles = { [g.profile.name]: { rev: g.profile.rev, sha256: g.profile.sha256 } };
  // The folder and the GitHub link are recorded with the repository (never a token).
  const link = linkOf(g.repo, config);
  if (s.role.role === "queue")
    Object.assign(v, { repo: g.repo.name, url: g.repo.url, base: g.repo.base, ...link, profiles });
  else if (s.role.role !== "chat") {
    v.repos = { [g.repo.name]: { url: g.repo.url, base: g.repo.base, ...link } };
    v.profiles = profiles;
    if (recipe.address !== address(s)) delete v.state_dir;
  }
  return v;
}

/** The whole installed file: the desired policy and the role's state folder. */
function wanted(config: string, p: Policy, s: InstallSlot): Obj {
  const v = desired(config, p, s);
  if (s.role.role !== "chat" && s.role.role !== "queue") v.state_dir = roleState(config, s);
  return v;
}

/** A builder, reviewer or Queue keeps the templates of earlier bindings, for work planned with them. */
function keepProfiles(role: string, installed: Obj, want: Obj): void {
  if (!["build", "review", "queue"].includes(role)) return;
  const old = installed.profiles;
  const now = want.profiles;
  if (old === null || typeof old !== "object" || now === null || typeof now !== "object") return;
  for (const [n, prof] of Object.entries(old)) if (!(n in now)) (now as Obj)[n] = prof;
}

/** Compare as JSON with sorted keys and the obsolete fields of `current` dropped. */
const same = (current: unknown, want: unknown) =>
  sortJson(stripObsolete(current)) === sortJson(want);
const sortJson = (v: unknown): string =>
  JSON.stringify(v, (_, x) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  );

/** `v` without the GitHub link and folder of its repository (top level, and in `repos`). */
function unlinked(v: Obj): Obj {
  const { github: _g, folder: _f, ...rest } = v;
  const repos = rest.repos;
  if (repos === null || typeof repos !== "object") return rest;
  rest.repos = Object.fromEntries(
    Object.entries(repos as Record<string, Obj>).map(([n, r]) => {
      const { github: _a, folder: _b, ...kept } = r;
      return [n, kept];
    }),
  );
  return rest;
}

/** The same policy, or one that differs only in the GitHub link and folder of its repository. */
const sameBinding = (current: Obj, want: Obj) =>
  same(current, want) || same(unlinked(stripObsolete(current) as Obj), unlinked(want));

/** The keys that bind a role file to its grant: a file that differs in one is never drift. */
const BINDING_KEYS = ["agent_id", "repos", "repo", "url", "base", "profiles", "state_dir"];

/**
 * Whether `current` is the file an older code version built for `want`: every field it has
 * equals the wanted one and the wanted file only adds fields (the recipe's new shape). The
 * binding fields must be equal wherever either side has them.
 */
function shapeDrift(current: Obj, want: Obj): boolean {
  const a = unlinked(stripObsolete(current) as Obj);
  const b = unlinked(want);
  for (const k of BINDING_KEYS)
    if ((k in a || k in b) && sortJson(a[k]) !== sortJson(b[k])) return false;
  return Object.keys(a).every((k) => k in b && sortJson(a[k]) === sortJson(b[k]));
}

const withoutCatalogFields = (v: Obj) => {
  const { command: _c, provider: _p, ...rest } = v;
  return rest;
};

const save = (path: string, v: Obj) =>
  files.save(dirname(path), path.slice(dirname(path).length + 1), JSON.stringify(v, null, 2));

export function differs(path: string, s: InstallSlot): string {
  const role = s.role.role;
  const recipe = s.role.recipe === role ? "" : ` --recipe ${role}=${s.role.recipe}`;
  return `Existing policy ${path} differs from the recipe ${s.role.recipe}; it was not replaced. To use the changed recipe, stop the supervisor and run \`hmu worker adopt ${s.grant.project} --repo ${s.grant.repo.name} --group ${s.grant.group} --template ${s.grant.profile.name} --override ${role}${recipe}\` (the old file is kept beside). If the team moved to another check template, add --rebind-template.`;
}

/** Rewrite an installed role file for the template the owner moved the team to. */
export function switchTemplate(config: string, p: Policy, s: InstallSlot): void {
  const v = wanted(config, p, s);
  const path = policyPath(config, s);
  if (!existsSync(path)) return;
  protectedPath(path, false);
  const existing = JSON.parse(readFileSync(path, "utf8")) as Obj;
  const rest = withoutCatalogFields(existing);
  if (v.profiles !== undefined) rest.profiles = v.profiles;
  if (!sameBinding(rest, v)) throw new Error(differs(path, s));
  keepProfiles(s.role.role, existing, v);
  if (!same(existing, v)) save(path, v);
}

/** Whether the Coordinator `old` has unfinished work under its template and `template` is another. */
export const waitsForOldTemplate = (config: string, old: InstallSlot, template: string) =>
  old.role.role === "shape" && old.grant.profile.name !== template && journals(config, old);

export const WAITING = "waiting for unfinished work under the old template";

/**
 * Whether the installed Coordinator `old` holds the Coordinator job `s` of its project: `s`
 * brings another template while `old` has unfinished work. A replacement with another agent
 * or device is the same role of the project, so it is held too.
 */
export const holds = (config: string, old: InstallSlot, s: InstallSlot) =>
  s.role.role === "shape" &&
  old.grant.project_id === s.grant.project_id &&
  waitsForOldTemplate(config, old, s.grant.profile.name);

export const installedSlots = (config: string): InstallSlot[] =>
  z.array(InstallSlot).parse(files.loadJson(stateDir(config), "installed.json") ?? []);

/** A new role file, never over an existing one. */
function create(path: string, v: Obj): void {
  files.createDir(dirname(path));
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(v, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function install(config: string, m: Machine, p: Policy, s: InstallSlot): void {
  const v = wanted(config, p, s);
  const olds = installedSlots(config);
  // First of the checks on what is installed: this wait ends by itself, and the owner reads why.
  if (olds.some((old) => holds(config, old, s))) throw new Error(WAITING);
  checkLegacy(config, m, s);
  for (const old of olds) {
    const moved =
      address(old) === address(s) && JSON.stringify(binding(old)) !== JSON.stringify(binding(s));
    const busy = () =>
      journals(config, old) ||
      (old.role.role === "chat" && answers.allAt(statePath(config, old)).length > 0);
    if (moved && busy())
      throw new Error(
        "An authorized override must wait for the previous worker device's journals to drain.",
      );
  }
  const path = policyPath(config, s);
  for (let d = dirname(path); d !== stateDir(config) && d !== dirname(d); d = dirname(d)) {
    if (existsSync(d)) protectedPath(d, true);
  }
  if (!existsSync(path)) create(path, v);
  else {
    protectedPath(path, false);
    const existing = JSON.parse(readFileSync(path, "utf8")) as Obj;
    keepProfiles(s.role.role, existing, v);
    // The grant this role was installed with last time: its entry in installed.json.
    const prior = olds.filter((o) => roleKey(o) === roleKey(s)).at(-1);
    if (same(existing, v)) {
      // Nothing to write.
    } else if (prior !== undefined && !sameSlot(prior, s)) {
      // The server's team changed since the last pass: the owner's save is the consent. The
      // file is made anew from the grant, the old one kept beside, as an override does.
      retire([path]);
      create(path, v);
    } else if (
      !sameBinding(withoutCatalogFields(existing), v) &&
      !shapeDrift(withoutCatalogFields(existing), v)
    ) {
      // An unchanged grant and another file: only one written before the catalog, or by an
      // older recipe shape (fields the current code adds), is the same role.
      throw new Error(differs(path, s));
    } else save(path, v);
  }
  bind(config, binding(s));
}

export const statePath = (config: string, s: InstallSlot) =>
  s.role.role === "chat"
    ? join(roleState(config, s), `${s.role.agent_id}.answers`)
    : roleState(config, s);

const hasFiles = (p: string) => {
  try {
    return readdirSync(p).length > 0;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
};

/** Whether the lane folder `d` holds unsettled work of `role`; a corrupt journal still counts. */
export function recoveryOnlyAt(d: string, role: Role): boolean {
  if (role === "chat") return answers.allAt(d).some((a) => a.parked === null);
  if (role === "queue") return existsSync(join(d, "observed.json")) || hasFiles(join(d, "cleanup"));
  return (
    hasFiles(join(d, "runs")) ||
    (role === "shape" && hasFiles(join(d, "coordinate-jobs"))) ||
    hasFiles(join(d, "salvage-notices"))
  );
}

export function journalsAt(d: string, role: Role): boolean {
  if (recoveryOnlyAt(d, role)) return true;
  if (role === "chat") return false;
  return ["claim.json", "shape-claim.json", "plan-review-claim.json"].some((n) =>
    existsSync(join(d, n)),
  );
}

/** The lanes a role has folders for: 0 and every `lanes/<k>`. */
export function existingLanes(base: string): number[] {
  let names: string[];
  try {
    names = readdirSync(join(base, "lanes"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [0];
    throw e;
  }
  return [0, ...names.filter((n) => /^[0-9]+$/.test(n) && Number(n) > 0).map(Number)].sort(
    (a, b) => a - b,
  );
}

/** The lanes of the role with unsettled work, lane 0 first. */
export function pendingLanes(config: string, s: InstallSlot): number[] {
  const base = statePath(config, s);
  const lanes = s.role.role === "chat" || s.role.role === "queue" ? [0] : existingLanes(base);
  return lanes.filter((l) => journalsAt(laneDir(base, l), s.role.role));
}

export const journals = (config: string, s: InstallSlot) => pendingLanes(config, s).length > 0;
