/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A machine's team in a project (hitmeup-server worker_machine/projects.rs
// and projects/stream.rs):
// - `GET` and `PUT /v1/projects/{p}/worker-team`: an admin binds one of its
//   own machines to the project with a repository, an approved template and
//   one recipe per role; a seat and a device per role are provisioned;
// - `GET /v1/worker/grants`: the machine's teams in every project, with
//   whether each role has work now;
// - `GET /v1/worker/events`: an event stream that wakes the machine when its
//   grants or the work visible to its roles change.

import { createHash } from "node:crypto";
import {
  ApiError,
  canonicalJson,
  GitAuthor,
  parseName,
  type RepoLink,
  RepoLinkFields,
  type WorkerReport,
} from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import { agentOwner } from "@hitmeup/store/src/project/agents.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { listPrincipals, principal } from "@hitmeup/store/src/project/principals.ts";
import { workRepos } from "@hitmeup/store/src/project/work-setup.ts";
import {
  provisionWorkerTeam,
  WORKER_ROLES,
  type WorkerRecipe,
  type WorkerRole,
  type WorkerTeamRead,
  workerReadyHint,
  workerTeams,
} from "@hitmeup/store/src/project/worker-team.ts";
import { listMemberships } from "@hitmeup/store/src/server/projects.ts";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { accountCaller, isLive } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify, subscribe } from "../hub.ts";
import { isAdmin, resolve, resolveMember } from "../projects.ts";
import { argument, name, profileView, validateChecks } from "../routes/work-setup.ts";
import { hash } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { linkView } from "../work/repo-link-view.ts";
import { type WorkerCaller, workerCaller, workerLive } from "./auth.ts";
import { BODY_MAX } from "./machines.ts";

type Json = Record<string, unknown>;

/** The check profile of a team set up with no template: no commands, so nothing for the machine to trust. */
export const NO_CHECKS = "none";
const NO_CHECKS_TIMEOUT_S = 600;

const WIRE: Record<WorkerRole, string> = {
  coordinator: "shape",
  builder: "build",
  reviewer: "review",
  queue: "queue",
  "chat-host": "chat",
};

/** The link fields a save names; none when it names none (the binding keeps its own). */
function link(r: RepoLink): { link?: RepoLink } {
  const { github, folder, landing, issues_intake, trusted_authors, issues_auto } = r;
  const named = [github, folder, landing, issues_intake, trusted_authors, issues_auto];
  if (named.every((x) => x === undefined)) return {};
  return { link: { github, folder, landing, issues_intake, trusted_authors, issues_auto } };
}

function view(
  db: ProjectDb,
  t: WorkerTeamRead,
  devices: boolean,
  report: WorkerReport | null,
  project?: string,
): Json {
  const roles = t.team.grants.map((g) => {
    const agent = principal(db, g.agent_id);
    if (agent === null) throw ApiError.addressNotFound("agent");
    const v: Json = {
      role: WIRE[g.role],
      recipe: g.label,
      agent: agent.name,
      agent_id: g.agent_id,
      family: g.family,
    };
    // Only an older machine binds a recipe to a tool; a catalog's Runs say theirs in their routes.
    const recipe = report?.recipes.find(
      (r) =>
        r.role === WIRE[g.role] && r.recipe === g.label && r.family === g.family && r.tool !== "",
    );
    if (recipe !== undefined) v.provider = { tool: recipe.tool, model: recipe.model };
    if (devices) {
      v.device_id = g.device_id;
      // The machine could not install this role: the owner reads why beside it.
      const off = report?.unavailable?.find(
        (u) => u.project_id === project && u.repo === t.team.repo.name && u.role === WIRE[g.role],
      );
      if (off !== undefined) v.unavailable = off.why;
    }
    return v;
  });
  const repo: Json = { name: t.team.repo.name, base: t.team.repo.base };
  let profile: Json = { name: t.team.profile.name, rev: t.team.profile.rev };
  Object.assign(repo, linkView(db, t.team.repo.name, devices));
  if (devices) {
    Object.assign(repo, { url: t.team.repo.url, author: t.team.repo.author });
    // The machine refused the working folder: its owner reads why beside the team.
    const refused = report?.refused?.find(
      (r) => r.project_id === project && r.repo === t.team.repo.name,
    );
    if (refused !== undefined) repo.refused = refused.why;
    profile = profileView(t.team.profile);
  }
  const out: Json = {
    mode: "team",
    worker_id: devices ? t.worker_id : null,
    group: t.group,
    repo,
    profile,
    roles,
  };
  // The machine settings its routing file lacks: its owner and admins read them beside the team.
  const missing = report?.missing;
  if (devices && missing !== undefined && missing.length > 0) out.missing = missing;
  return out;
}

const Setup = z.strictObject({
  worker_id: z.string(),
  group: z.string().nullish(),
  repo: z.strictObject({
    ...RepoLinkFields,
    author: GitAuthor.nullish(),
    name: z.string(),
    url: z.string(),
    base: z.string(),
  }),
  /** A check template the machine reported; none: the team keeps its own, or a new one has no checks. */
  template: z.string().nullish(),
  adopt: z.record(z.string(), z.string()).default(() => ({})),
  overrides: z.record(z.string(), z.string()).default(() => ({})),
  rebind_template: z.boolean().default(false),
});

// Why a setup is refused with scope.forbidden: each case names the right that is missing.
const NOT_ADMIN_HINT =
  "The signed-in person is not an active admin or owner of this project. Do this in Settings -> Team as the project owner, or sign in as an owner or admin.";
const NOT_YOUR_WORKER_HINT =
  "This worker was not enrolled by the signed-in account (or it was revoked). Use a worker enrolled by this account.";
const SETUP_REFUSED_HINT =
  "The project refused to set up this team for the signed-in person: an owner or admin must do it in Settings -> Team.";

/** `PUT /v1/projects/{p}/worker-team`. */
export async function set(c: Context, st: AppState): Promise<Response> {
  const who = accountCaller(c.req.raw.headers, st);
  const req = await jsonBody(c, Setup, BODY_MAX);
  const repoName = name(req.repo.name, "repo");
  const url = argument(req.repo.url, "url", 500);
  const base = argument(req.repo.base, "base", 100);
  const named = req.template === undefined || req.template === null || req.template === "";
  const template = named ? null : name(req.template ?? "", "template");
  const group = req.group ?? null;
  if (group !== null) {
    try {
      parseName(group);
    } catch (e) {
      throw invalid((e as Error).message);
    }
  }
  const wires = Object.values(WIRE);
  for (const k of [...Object.keys(req.adopt), ...Object.keys(req.overrides)]) {
    if (!wires.includes(k)) throw invalid("Unknown worker role.");
  }
  if (!isLive(st, who)) throw ApiError.authInvalid();
  const ip = resolve(st.db, st.projects, who.account_id, c.req.param("p") ?? "");
  if (ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
    throw ApiError.scopeForbidden().withHint(NOT_ADMIN_HINT);
  const w = worker(st.db, req.worker_id);
  if (w === null || w.account_id !== who.account_id || w.revoked_at !== null)
    throw ApiError.scopeForbidden().withHint(NOT_YOUR_WORKER_HINT);
  const report = w.report;
  if (report === null) throw invalid("The worker must report its recipes and templates first.");
  // The team already set up for this repository, if any: a save that names no recipe for a role
  // keeps the one the role has, never the machine's default; one that names no template keeps
  // the team's checks.
  const existing = workerTeams(ip.db, who.account_id, w.id);
  const mineTeam = existing.find((t) => t.team.repo.name === repoName)?.team;
  const current = mineTeam?.grants;
  // The checks: a reported template's, the team's own, or none (the builder and the reviewer
  // decide what to run; a project may have nothing to check).
  let profileName = NO_CHECKS;
  let checks: string[][] = [];
  let timeout = NO_CHECKS_TIMEOUT_S;
  if (template !== null) {
    const templates = report.templates.filter((t) => t.name === template);
    const [tpl] = templates;
    if (templates.length !== 1 || tpl === undefined) throw invalid("Select one reported template.");
    validateChecks(tpl.checks, tpl.timeout_s);
    const digest = createHash("sha256")
      .update(canonicalJson({ checks: tpl.checks, timeout_s: tpl.timeout_s }))
      .digest("hex");
    if (tpl.digest !== digest) throw invalid("Template digest does not match approved checks.");
    [profileName, checks, timeout] = [template, tpl.checks.map((c) => [...c]), tpl.timeout_s];
  } else if (mineTeam !== undefined) {
    const p = mineTeam.profile;
    // Stored as its JSON text.
    [profileName, checks, timeout] = [p.name, JSON.parse(p.checks) as string[][], p.timeout_s];
  }
  const recipes: WorkerRecipe[] = WORKER_ROLES.map((role) => {
    const key = WIRE[role];
    const mine = report.recipes.filter((r) => r.role === key);
    const kept = current?.find((g) => g.role === role)?.label;
    const want = req.overrides[key] ?? kept ?? key;
    const r =
      mine.find((x) => x.recipe === want) ??
      (!(key in req.overrides) && mine.length === 1 ? mine[0] : undefined);
    if (r === undefined) throw invalid(`Select an approved recipe for ${key}.`);
    const a = req.adopt[key];
    // An agent to adopt: by id when it exists here, else by name.
    let adopt: { id: string } | { name: string } | null = null;
    if (a !== undefined) adopt = principal(ip.db, a) !== null ? { id: a } : { name: a };
    return { role, label: r.recipe, family: r.family, adopt, override_role: key in req.overrides };
  });
  // Replays pin the team's revision even if a newer profile was published.
  const rev =
    existing.find((t) => t.team.repo.name === repoName && t.team.profile.name === profileName)?.team
      .profile.rev ?? null;
  const setup = {
    owner_account: who.account_id,
    actor: ip.me.id,
    worker_id: w.id,
    public_key: w.public_key,
    group_name: group,
    repo: repoName,
    repo_url: url,
    author: req.repo.author ?? null,
    ...link(req.repo),
    base,
    profile: profileName,
    profile_rev: rev,
    checks: JSON.stringify(checks),
    timeout_s: timeout,
    rebind_template: req.rebind_template,
    recipes,
  };
  try {
    provisionWorkerTeam(ip.db, setup, stNow(st));
  } catch (e) {
    if (e instanceof StoreError && e.detail.kind === "forbidden")
      throw ApiError.scopeForbidden().withHint(SETUP_REFUSED_HINT);
    throw e;
  }
  notify(st.hub, ip.project.id);
  const t = workerTeams(ip.db, who.account_id, w.id).find((x) => x.team.repo.name === repoName);
  if (t === undefined) throw new Error("Missing provisioned team");
  return c.json(view(ip.db, t, true, report, ip.project.id));
}

/** `GET /v1/projects/{p}/worker-team`. */
export function show(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  if (!isLive(st, who)) throw ApiError.authInvalid();
  const ip = resolve(st.db, st.projects, who.account_id, c.req.param("p") ?? "");
  if (ip.project.state !== "active" || ip.me.paused_at !== null) throw ApiError.scopeForbidden();
  const items: Json[] = [];
  // The repositories bound to a machine of this caller: only for those is a folder theirs to see.
  const mine = new Set<string>();
  for (const t of workerTeams(ip.db, null, null)) {
    const w = worker(st.db, t.worker_id);
    if (w === null || w.revoked_at !== null || w.account_id !== t.owner_account_id) continue;
    // Device identifiers belong only to this machine's actual account owner.
    const owns = w.account_id === who.account_id && isAdmin(ip.me);
    if (owns) mine.add(t.team.repo.name);
    items.push(view(ip.db, t, owns, w.report, ip.project.id));
  }
  const out: Json = {
    ...(items[0] ?? {
      mode: "manual",
      worker_id: null,
      group: null,
      roles: [],
      repo: null,
      profile: null,
    }),
    items,
  };
  if (isAdmin(ip.me)) {
    out.available_repos = workRepos(ip.db).map((r) => ({
      name: r.name,
      url: r.url,
      base: r.base,
      author: r.author,
      ...linkView(ip.db, r.name, mine.has(r.name)),
    }));
    out.available_principals = listPrincipals(ip.db)
      .filter((p) => p.kind === "agent" && p.removed_at === null)
      .filter((p) => agentOwner(ip.db, p.id)?.owner_account_id === who.account_id)
      .map((p) => ({ id: p.id, name: p.name, roles: p.roles }));
  }
  return c.json(out);
}

/** The machine's teams in every project where its account is an active admin. */
export function directory(st: AppState, who: WorkerCaller): Json[] {
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const items: Json[] = [];
  for (const m of listMemberships(st.db, who.account_id)) {
    const ip = resolveMember(st.db, st.projects, who.account_id, m.project_id);
    if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
      continue;
    for (const t of workerTeams(ip.db, who.account_id, who.worker_id)) {
      const v = view(ip.db, t, true, null);
      v.project = ip.project.name;
      v.project_id = ip.project.id;
      const positions: [string, string | null][] = [];
      (v.roles as Json[]).forEach((role, i) => {
        const grant = t.team.grants[i];
        if (grant === undefined) return;
        const ready = workerReadyHint(ip.db, t.team.group_id, t.team.repo.name, grant, stNow(st));
        role.ready = ready !== null;
        positions.push([grant.device_id, ready]);
      });
      v.wake_stamp = Buffer.from(hash(JSON.stringify(positions))).toString("hex");
      items.push(v);
    }
  }
  return items;
}

/** `GET /v1/worker/grants`. */
export function grants(c: Context, st: AppState): Response {
  return c.json({ items: directory(st, workerCaller(c.req.raw.headers, st)) });
}

/** Only a grant change or a change in work visible to its roles notifies the machine. */
function inspect(st: AppState, who: WorkerCaller): Map<string, string> {
  const out = new Map<string, string>();
  for (const item of directory(st, who)) out.set(String(item.project_id), JSON.stringify(item));
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  return out;
}

/** `GET /v1/worker/events`. */
export function events(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  let old = inspect(st, who);
  return streamSSE(c, async (s) => {
    let wake: (() => void) | null = null;
    const stop = subscribe(st.hub, () => wake?.());
    s.onAbort(() => {
      stop();
      wake?.();
    });
    try {
      await s.writeSSE({ event: "ready", data: "{}" });
      while (!s.aborted && !st.stopping) {
        const timedOut = await new Promise<boolean>((done) => {
          const t = setTimeout(() => done(true), 15_000);
          wake = () => {
            clearTimeout(t);
            done(false);
          };
        });
        wake = null;
        if (s.aborted) break;
        let current: Map<string, string>;
        try {
          current = inspect(st, who);
        } catch {
          break;
        }
        const changed = [...current].filter(([id, pos]) => old.get(id) !== pos).map(([id]) => id);
        old = current;
        if (changed.length > 0)
          await s.writeSSE({ event: "wake", data: JSON.stringify({ projects: changed }) });
        else if (timedOut) await s.write(": keep-alive\n\n");
      }
    } finally {
      stop();
    }
  });
}
