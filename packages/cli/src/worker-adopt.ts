/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker adopt` (crates/hmu/src/worker_adopt.rs and worker_rebind.rs):
// provision or adopt this worker's team in a project as the person signed
// in, with role overrides and a move to another check template.

import { ClientError, segment } from "@hitmeup/client";
import { type Env, EXIT_ERROR } from "./env.ts";
import { api, Failure } from "./failure.ts";
import { printJson, session } from "./io.ts";
import { machine } from "./worker-auth.ts";
import { locked, wrap } from "./worker-cmd.ts";
import { installedSlots, Profile, switchTemplate, waitsForOldTemplate } from "./worker-install.ts";
import { checkName, loadPolicy, ROLES, Role, recipeOf, templateError } from "./worker-policy.ts";
import { readyIn, retire } from "./worker-refresh.ts";
import { persist } from "./worker-state.ts";

export interface AdoptOptions {
  repo: string;
  template: string;
  group: string;
  adopt: string[];
  recipe: string[];
  overrides: string[];
  rebindTemplate: boolean;
}

function selections(items: string[]): Map<Role, string> {
  const out = new Map<Role, string>();
  for (const item of items) {
    const i = item.indexOf("=");
    if (i < 0) throw new Error("Use ROLE=NAME.");
    const role = Role.safeParse(item.slice(0, i));
    if (!role.success) throw new Error("Unknown worker role.");
    checkName(item.slice(i + 1));
    if (out.has(role.data)) throw new Error("Each role may be selected only once.");
    out.set(role.data, item.slice(i + 1));
  }
  return out;
}

/** A scope.forbidden refusal of the setup, saying the missing right and what to do; code and status stay. */
function forbidden(e: unknown, project: string): Failure | undefined {
  if (!(e instanceof ClientError) || e.code !== "scope.forbidden") return undefined;
  const notWorker = (e.server?.hint ?? "").includes("enrolled");
  const right = notWorker
    ? "a worker enrolled by the account you are signed in as"
    : "an active admin or owner role in this project for the person signed in";
  const todo = notWorker
    ? "Use a worker enrolled by this account, or sign in as the account that enrolled this one."
    : `Do this in Settings -> Team as the project owner, or sign in as an owner or admin of ${project}.`;
  return new Failure(
    EXIT_ERROR,
    `scope.forbidden: adopting needs ${right}. ${todo}`,
    e.code,
    e.server,
  );
}

/** Provision or adopt this worker's team in `project` as the person signed in. */
export const workerAdopt = (env: Env, project: string, o: AdoptOptions) =>
  locked(env, () =>
    wrap(async () => {
      for (const v of [project, o.repo, o.template, o.group]) checkName(v);
      const principals = selections(o.adopt);
      const selected = selections(o.recipe);
      const overrides = o.overrides.map((r) => Role.parse(r));
      const m = machine(env);
      const p = loadPolicy(env.configDir);
      const t = p.templates[o.template];
      if (t === undefined) throw new Error("Import the trusted check template first.");
      const why = templateError(t);
      if (why !== undefined) throw new Error(why);
      const labels: Record<string, string> = {};
      for (const role of ROLES) {
        const label = selected.get(role) ?? role;
        recipeOf(p, role, label);
        if (selected.has(role) || overrides.includes(role)) labels[role] = label;
      }
      const { client: human } = session(env);
      if (human.server !== m.server)
        throw new Error("Human login and enrolled worker have different origins.");
      const base = `/v1/projects/${segment(project)}`;
      const repos = (await human
        .call("GET", `${base}/repos`)
        .catch((e) => Promise.reject(api(e)))) as {
        items?: { name?: unknown; url?: unknown; base?: unknown }[];
      };
      const existing = repos.items?.find((r) => r.name === o.repo);
      if (existing === undefined) throw new Error("Repository must already exist in this project.");
      if (typeof existing.url !== "string") throw new Error("Repository URL missing.");
      if (typeof existing.base !== "string" || existing.base === "")
        throw new Error("Repository base missing.");
      const { allowRepo } = await import("./worker-policy.ts");
      allowRepo(p.trust, existing.url);
      const request: Record<string, unknown> = {
        worker_id: m.worker_id,
        group: o.group,
        repo: { name: o.repo, url: existing.url, base: existing.base },
        template: o.template,
        adopt: Object.fromEntries(principals),
        overrides: labels,
      };
      const serves = (s: ReturnType<typeof installedSlots>[number]) =>
        [s.grant.project, s.grant.project_id].some(
          (x) => x.toLowerCase() === project.toLowerCase(),
        ) && s.grant.repo.name.toLowerCase() === o.repo.toLowerCase();
      if (o.rebindTemplate) {
        for (const s of installedSlots(env.configDir)) {
          if (serves(s) && waitsForOldTemplate(env.configDir, s, o.template)) {
            throw new Error(
              "The Coordinator has unfinished work under the old template. Run `hmu worker run --once` until it finishes, then run this command again. Nothing changed.",
            );
          }
        }
        request.rebind_template = true;
      }
      // An overridden role takes its recipe anew: its installed file goes aside.
      const replaced = overrides.flatMap((r) => readyIn(env.configDir, project, r));
      const team = (await human
        .call("PUT", `${base}/worker-team`, { body: request })
        .catch((e) => Promise.reject(forbidden(e, project) ?? api(e)))) as Record<string, unknown>;
      if (o.rebindTemplate) {
        const profile = Profile.safeParse(team.profile);
        if (!profile.success) throw new Error("The server's reply has no usable check profile.");
        const roles = Array.isArray(team.roles) ? (team.roles as { device_id?: unknown }[]) : [];
        const all = installedSlots(env.configDir);
        let changed = false;
        for (const [i, s] of all.entries()) {
          if (!serves(s) || !roles.some((r) => r.device_id === s.role.device_id)) continue;
          const next = { ...s, grant: { ...s.grant, profile: profile.data } };
          switchTemplate(env.configDir, p, next);
          all[i] = next;
          changed = true;
        }
        if (changed) persist(env.configDir, "installed.json", JSON.stringify(all));
      }
      retire(replaced);
      printJson(env, team);
    }),
  );
