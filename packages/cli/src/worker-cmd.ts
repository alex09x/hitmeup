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
import { salvageLines, salvageStatus } from "./salvage.ts";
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
import { drainedLine, drainView, startWorker } from "./worker-drain.ts";
import { eligible } from "./worker-install.ts";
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
import { ready, retire } from "./worker-refresh.ts";
import { runWorker } from "./worker-schedule.ts";
import { loadMachine, lockWorker, persist, stateDir } from "./worker-state.ts";
import { directory } from "./worker-supervisor.ts";

export const wrap = async <T>(f: () => T | Promise<T>): Promise<T> => {
  try {
    return await f();
  } catch (e) {
    if ((e as Failure).code !== undefined && (e as Failure).errorCode !== undefined) throw e;
    throw local((e as Error).message);
  }
};

/** Run `f` holding the worker lock (one writer of the worker's files). */
export async function locked<T>(env: Env, f: () => Promise<T>): Promise<T> {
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

/** `hmu worker status`: JSON, or with `text` the machine, the drain and the salvage folder as lines. */
export async function workerStatus(env: Env, text = false): Promise<void> {
  const [m, p] = await wrap(() => [loadMachine(env.configDir), loadPolicy(env.configDir)] as const);
  const machineId =
    m === undefined
      ? null
      : { worker_id: m.worker_id, server: m.server, server_id: m.server_id, name: m.name };
  const drain = await wrap(() => drainView(env.configDir));
  if (text) {
    const lines = [
      m === undefined ? "machine: not enrolled" : `machine: ${m.name} (${m.worker_id})`,
    ];
    if (drain !== undefined) {
      lines.push(`draining: ${drain.runs_left} Runs left`);
      for (const r of [...drain.handed_over, ...drain.preserved, ...drain.stopped])
        lines.push(drainedLine(r));
    }
    lines.push(...(await wrap(() => salvageLines(env.configDir))));
    env.out(`${lines.join("\n")}\n`);
    return;
  }
  const salvaged = await wrap(() => salvageStatus(env.configDir));
  const out = { machine: machineId, capabilities: report(p), ...salvaged };
  printJson(env, drain === undefined ? out : { ...out, draining: true, drain });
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
        // The file that role keeps its source in.
        let path = runnerConfigPath(config, project, agent);
        if (role === "chat") path = hostConfigPath(config, project, agent);
        else if (role === "queue") path = queuePolicyPath(config, project, agent);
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

export { type AdoptOptions, workerAdopt } from "./worker-adopt.ts";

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

/**
 * `given` is the start time the tests choose; otherwise the time is read by
 * `startWorker` inside the guard, just before the lock is taken, so a drain
 * request made to the worker that held the lock before is older than it and
 * one made from the moment this worker holds the lock is not.
 */
export async function workerRun(
  env: Env,
  once: boolean,
  delegated: boolean,
  given?: Date,
): Promise<void> {
  const { held, since } = await wrap(() => startWorker(env.configDir, given));
  try {
    await runWorker(env, once, delegated, undefined, undefined, since);
  } finally {
    held.close();
  }
}
