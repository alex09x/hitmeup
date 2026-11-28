/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker …` (crates/hmu/src/worker.rs, worker_adopt.rs,
// worker_rebind.rs, worker_approve.rs and the imports of worker_policy.rs):
// enroll the machine, import local recipes (never reading provider
// credentials), adopt a project's team, trust folders, namespaces,
// templates and agent commands, check an agent, publish the report, run.

import { readFileSync, realpathSync, statSync } from "node:fs";
import { segment } from "@hitmeup/client";
import { commandDigest, Provider } from "@hitmeup/proto";
import { load as loadKey, parseAddress } from "./agentkey.ts";
import type { Env } from "./env.ts";
import { api, type Failure } from "./failure.ts";
import { hostConfigPath, loadHostConfig } from "./host-config.ts";
import { printJson, session } from "./io.ts";
import { queuePolicyPath, readQueuePolicy } from "./queue-policy.ts";
import { addLimits } from "./route-limits.ts";
import { loadRunnerConfig, runnerConfigPath } from "./runner-config.ts";
import { enroll as enrollMachine, local, login, machine } from "./worker-auth.ts";
import {
  agentOf,
  commandRev,
  loadCatalog,
  pull,
  refresh,
  reportApproval,
  saveCatalog,
  shown,
} from "./worker-catalog.ts";
import { checkByName } from "./worker-chat.ts";
import {
  eligible,
  installedSlots,
  journals,
  Profile,
  ready,
  readyIn,
  retire,
  switchTemplate,
} from "./worker-install.ts";
import {
  approve,
  approved,
  checkName,
  loadPolicy,
  namespace,
  type Recipe,
  ROLES,
  Role,
  recipeOf,
  report,
  reported,
  Template,
  templateError,
  updatePolicy,
} from "./worker-policy.ts";
import { runWorker } from "./worker-schedule.ts";
import { loadMachine, lockWorker, persist, stateDir } from "./worker-state.ts";
import { directory } from "./worker-supervisor.ts";

const wrap = async <T>(f: () => T | Promise<T>): Promise<T> => {
  try {
    return await f();
  } catch (e) {
    if ((e as Failure).code !== undefined && (e as Failure).errorCode !== undefined) throw e;
    throw local((e as Error).message);
  }
};

/** Run `f` holding the worker lock (one writer of the worker's files). */
async function locked<T>(env: Env, f: () => Promise<T>): Promise<T> {
  const held = await wrap(() => lockWorker(env.configDir));
  try {
    return await f();
  } finally {
    held.close();
  }
}

export const workerEnroll = (env: Env, name: string) =>
  locked(env, async () => {
    const m = await enrollMachine(env, name);
    printJson(env, {
      worker_id: m.worker_id,
      server: m.server,
      server_id: m.server_id,
      name: m.name,
    });
  });

export async function workerStatus(env: Env): Promise<void> {
  const [m, p] = await wrap(() => [loadMachine(env.configDir), loadPolicy(env.configDir)] as const);
  const machineId =
    m === undefined
      ? null
      : { worker_id: m.worker_id, server: m.server, server_id: m.server_id, name: m.name };
  printJson(env, { machine: machineId, capabilities: report(p) });
}

export interface ImportOptions {
  role: string;
  from?: string;
  file?: string;
  name?: string;
  tool: string;
  model: string;
  family: string;
}

/** Keep `recipe` as role `role`'s recipe (named `label`); the roles that ran the old one take it at the next pass. */
async function store(
  config: string,
  role: Role,
  label: string | undefined,
  recipe: Recipe,
): Promise<void> {
  let worker: string | undefined;
  try {
    worker = realpathSync(stateDir(config));
  } catch {
    worker = undefined;
  }
  if (worker !== undefined && recipe.source.startsWith(`${worker}/`)) {
    throw new Error(
      "This file belongs to the worker. Import the recipe's own policy file (`--from PROJECT/AGENT` or a file outside the worker folder).",
    );
  }
  const named = label !== undefined && label !== role ? label : undefined;
  if (named !== undefined) checkName(named);
  const installed = ready(config, role, named ?? role);
  await updatePolicy(config, (p) => {
    if (named !== undefined) p.named[role] = { ...(p.named[role] ?? {}), [named]: recipe };
    else p.recipes[role] = recipe;
  });
  retire(installed);
}

function checkSource(role: Role, path: string, agentId: string): void {
  if (role === "chat") loadHostConfig(path, agentId);
  else if (role === "queue") readQueuePolicy(path, agentId);
  else loadRunnerConfig(path, agentId);
}

export const workerImport = (env: Env, o: ImportOptions) =>
  locked(env, () =>
    wrap(async () => {
      const role = Role.parse(o.role);
      if (!Provider.safeParse({ tool: o.tool, model: o.model }).success)
        throw new Error("Each provider label needs 1 to 80 visible characters on one line.");
      checkName(o.family);
      const config = env.configDir;
      if (o.from !== undefined) {
        const pa = parseAddress(o.from);
        if (pa === undefined) throw new Error("Use project/agent.");
        const [project, agent] = pa;
        checkName(project);
        checkName(agent);
        const k = loadKey(config, project, agent);
        if (k === undefined) throw new Error("No enrolled local agent at that address.");
        const path =
          role === "chat"
            ? hostConfigPath(config, project, agent)
            : role === "queue"
              ? queuePolicyPath(config, project, agent)
              : runnerConfigPath(config, project, agent);
        checkSource(role, path, k.agent_id);
        await store(config, role, o.name, {
          tool: o.tool,
          model: o.model,
          family: o.family,
          source: realpathSync(path),
          address: `${project}/${agent}`,
        });
      } else {
        if (o.file === undefined) throw new Error("Use --from or --file.");
        const source = realpathSync(o.file);
        let worker: string | undefined;
        try {
          worker = realpathSync(stateDir(config));
        } catch {
          worker = undefined;
        }
        if (worker !== undefined && source.startsWith(`${worker}/`)) {
          throw new Error(
            "This file belongs to the worker. Import the recipe's own policy file (`--from PROJECT/AGENT` or a file outside the worker folder).",
          );
        }
        const id = (JSON.parse(readFileSync(source, "utf8")) as { agent_id?: unknown }).agent_id;
        if (typeof id !== "string" || id === "")
          throw new Error("Policy FILE needs an agent_id placeholder.");
        checkSource(role, source, id);
        await store(config, role, o.name, {
          tool: o.tool,
          model: o.model,
          family: o.family,
          source,
          address: "",
        });
      }
      env.out(`Imported local ${role} recipe; provider credentials were not read or copied.\n`);
    }),
  );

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
          if (
            serves(s) &&
            s.role.role === "shape" &&
            s.grant.profile.name !== o.template &&
            journals(env.configDir, s)
          ) {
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
        .catch((e) => Promise.reject(api(e)))) as Record<string, unknown>;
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

export const workerTrustFolder = (env: Env, path: string) =>
  locked(env, () =>
    wrap(async () => {
      const real = realpathSync(path);
      if (!statSync(real).isDirectory()) throw new Error("Trust folder must be a directory.");
      await updatePolicy(env.configDir, (p) => {
        if (!p.trust.folders.includes(real)) p.trust.folders.push(real);
      });
      env.out("Saved local worker trust.\n");
    }),
  );

export const workerTrustNamespace = (env: Env, host: string, ns: string) =>
  locked(env, () =>
    wrap(async () => {
      const n = namespace(host, ns);
      await updatePolicy(env.configDir, (p) => {
        if (!p.trust.namespaces.some((x) => x.host === n.host && x.namespace === n.namespace))
          p.trust.namespaces.push(n);
      });
      env.out("Saved local worker trust.\n");
    }),
  );

export const workerTrustTemplate = (env: Env, name: string, file: string) =>
  locked(env, () =>
    wrap(async () => {
      checkName(name);
      const t = Template.parse(JSON.parse(readFileSync(file, "utf8")));
      const why = templateError(t);
      if (why !== undefined) throw new Error(why);
      await updatePolicy(env.configDir, (p) => {
        p.templates[name] = t;
      });
      env.out("Saved local worker trust.\n");
    }),
  );

/** `hmu worker trust agent NAME [--yes]`: allow the exact command of one catalog agent, after it is shown. */
export const workerTrustAgent = (env: Env, name: string, yes: boolean) =>
  wrap(async () => {
    const m = machine(env);
    const c = await login(m).then(
      ([cl]) => cl,
      () => undefined,
    );
    const read = c === undefined ? undefined : await pull(c, env.configDir).catch(() => undefined);
    const cached = read ?? loadCatalog(env.configDir);
    if (cached === undefined)
      throw new Error("The server is out of reach and this machine keeps no agent catalog.");
    const a = agentOf(cached, name);
    if (a === undefined) throw new Error(`This machine's agent catalog has no agent \`${name}\`.`);
    if (read === undefined) env.out("The server is out of reach: this is the catalog last read.\n");
    env.out(shown(a));
    const digest = commandDigest(a.command, a.name);
    const rev = commandRev(cached, name);
    if (approved(loadPolicy(env.configDir).trust, a))
      env.out("This command is already allowed on this machine.\n");
    else {
      if (!yes && env.prompt("Allow this command on this machine? Type yes: ")?.trim() !== "yes") {
        throw new Error("Not allowed: nothing was written (answer `yes`, or pass --yes).");
      }
      await updatePolicy(env.configDir, (p) => {
        approve(p.trust, a, rev);
      });
      env.out(`Allowed agent ${name} with digest ${digest} on this machine.\n`);
    }
    const unreported = loadPolicy(env.configDir).trust.unreported[name];
    if (read !== undefined && unreported === undefined && !cached.awaiting.includes(name)) return;
    const now =
      c === undefined
        ? undefined
        : await reportApproval(c, env.configDir, name, digest, unreported ?? rev);
    if (now !== undefined) {
      saveCatalog(env.configDir, now);
      await updatePolicy(env.configDir, (p) => reported(p.trust, name, digest));
    } else
      env.out("The server was not told yet; the worker tells it when it next reads the catalog.\n");
  });

export const workerCheck = (env: Env, name: string) =>
  wrap(async () => {
    const m = machine(env);
    const c = await login(m).then(
      ([cl]) => cl,
      () => undefined,
    );
    printJson(env, await checkByName(env.configDir, c, name));
  });

export const workerTeams = (env: Env) =>
  wrap(async () => {
    const [c] = await login(machine(env));
    const p = loadPolicy(env.configDir);
    const [grants] = await directory(c);
    const items = grants.map((g) => ({
      project: g.project,
      group: g.group,
      roles: g.roles.map((r) => {
        let ok = true;
        try {
          eligible(p, g, r);
        } catch {
          ok = false;
        }
        return { role: r.role, recipe: r.recipe, agent: r.agent, eligible: ok };
      }),
    }));
    printJson(env, {
      items,
      hint: "Adoption is controlled by local import/trust; team grants are administered on the server.",
    });
  });

export const workerReport = (env: Env) =>
  locked(env, () =>
    wrap(async () => {
      const [c] = await login(machine(env));
      const p = loadPolicy(env.configDir);
      const [catalog, stale] = await refresh(c, env.configDir);
      if (stale !== undefined) env.out(`agent catalog not read (${stale}); the kept copy stays\n`);
      const r = report(p);
      addLimits(r, env.configDir, catalog, p, Date.now());
      await c.call("PUT", "/v1/worker/report", { body: r }).catch((e) => Promise.reject(api(e)));
      env.out("Published one worker slot and local capabilities.\n");
    }),
  );

export const workerRun = (env: Env, once: boolean, delegated: boolean) =>
  locked(env, () => runWorker(env, once, delegated));
