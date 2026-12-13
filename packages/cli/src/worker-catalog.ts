/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine's agent catalog (crates/hmu/src/worker_catalog.rs and
// worker_approvals.rs): pulled from the server over the worker's session
// (`GET /v1/worker/agents`) and kept whole in `<config>/worker/catalog.json`,
// so the executor goes on with the last copy while the server is away. An
// agent is launched only when the digest of its command now is the one the
// owner allowed here; approvals that no longer hold are forgotten, and the
// ones the server was not told of are told.

import { type Client, files, segment } from "@hitmeup/client";
import {
  type Agent,
  AgentShape,
  CatalogShape,
  Concurrency,
  catalogError,
  commandDigest,
  REASONS,
} from "@hitmeup/proto";
import { z } from "zod";
import { markTold, noteCatalog, untold } from "./agent-budget.ts";
import { changedAgents, usable } from "./route-gone.ts";
import {
  approved,
  forgetAgent,
  loadPolicy,
  reported,
  type Trust,
  updatePolicy,
} from "./worker-policy.ts";
import { persist, stateDir } from "./worker-state.ts";

export const FILE = "catalog.json";

const REASON_TEXT: Record<string, string> = REASONS;

export const Cached = z.strictObject({
  /** The server's revision; 0: the catalog was never set there. */
  rev: z.number().int(),
  catalog: CatalogShape,
  /** The agents the server shows as waiting for approval on the machine. */
  awaiting: z.array(z.string()).default(() => []),
  /** Agent name → the server's revision at which its command was last set. */
  revs: z.record(z.string(), z.number().int()).default(() => ({})),
  /** Agent name → why it is not connected (its program missing or not runnable). */
  unconnected: z.record(z.string(), z.string()).default(() => ({})),
});
export type Cached = z.infer<typeof Cached>;

/** The catalog's agents run here once it was set on the server; emptied, it runs nothing. */
export const active = (c: Cached) => c.rev > 0 || c.catalog.agents.length > 0;
export const concurrency = (c: Cached) => (c.rev > 0 ? c.catalog.concurrency : undefined);
export const agentOf = (c: Cached, name: string) => c.catalog.agents.find((a) => a.name === name);
export const commandRev = (c: Cached, name: string) => c.revs[name] ?? 0;
export const total = (c: Cached) => concurrency(c)?.total;
export const cap = (c: Cached, name: string) => concurrency(c)?.per_agent[name];

/** Why an agent is not connected, from the server's checks of its command now. */
function notConnected(checks: unknown): string | undefined {
  const o = (v: unknown) =>
    v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const found = o(checks).found;
  const last = o(found === undefined || found === null ? o(checks).last : found);
  const result = o(last.result);
  if (last.state !== "done" || result.answered !== false) return undefined;
  const why = result.reason;
  return why === "program_missing" || why === "not_executable" ? why : undefined;
}

/** The server's view of the catalog, as the machine keeps it. */
export function parseCatalog(v: unknown): Cached {
  const bad = (why: string) => new Error(`the server's agent catalog: ${why}`);
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o?.agents)) throw bad("no agents");
  const agents: Agent[] = [];
  const awaiting: string[] = [];
  const revs: Record<string, number> = {};
  const unconnected: Record<string, string> = {};
  const checks = (o.checks ?? {}) as Record<string, unknown>;
  for (const item of o.agents) {
    if (item === null || typeof item !== "object" || Array.isArray(item))
      throw bad("an agent is not an object");
    const { digest: _d, approval, command_rev, ...rest } = item as Record<string, unknown>;
    const a = AgentShape.safeParse(rest);
    if (!a.success) throw bad(a.error.issues[0]?.message ?? "invalid agent");
    if (approval !== "approved") awaiting.push(a.data.name);
    if (Number.isInteger(command_rev)) revs[a.data.name] = command_rev as number;
    const why = notConnected(checks[a.data.name]);
    if (why !== undefined) unconnected[a.data.name] = why;
    agents.push(a.data);
  }
  agents.sort((x, y) => x.position - y.position);
  const conc = Concurrency.safeParse(o.concurrency);
  if (!conc.success) throw bad(conc.error.issues[0]?.message ?? "invalid concurrency");
  const catalog = {
    agents,
    concurrency: conc.data,
    effort_descriptions: (o.effort_descriptions ?? {}) as Record<string, string>,
  };
  const parsed = CatalogShape.safeParse(catalog);
  if (!parsed.success) throw bad(parsed.error.issues[0]?.message ?? "invalid catalog");
  const why = catalogError(parsed.data);
  if (why !== undefined) throw bad(why);
  if (!Number.isInteger(o.rev)) throw bad("no revision");
  return { rev: o.rev as number, catalog: parsed.data, awaiting, revs, unconnected };
}

/** Routing has already validated its catalog. Detect a refresh during the remote
 * choice without re-parsing the whole snapshot or throwing on a failed read. */
export function storedRevision(config: string): number | null | undefined {
  try {
    const raw = files.loadJson(stateDir(config), FILE);
    if (raw === undefined) return undefined;
    const result = z.object({ rev: z.number().int() }).safeParse(raw);
    return result.success ? result.data.rev : null;
  } catch {
    return null;
  }
}

/** The kept copy, if the machine ever read one. */
export function loadCatalog(config: string): Cached | undefined {
  const v = files.loadJson(stateDir(config), FILE);
  if (v === undefined) return undefined;
  const c = Cached.parse(v);
  const why = catalogError(c.catalog);
  if (why !== undefined) throw new Error(`${FILE}: ${why}`);
  return c;
}

/** The kept copy once the catalog was set; a copy that cannot be read runs nothing, never the recipes. */
export function activeCatalog(config: string): Cached | undefined {
  try {
    const c = loadCatalog(config);
    return c !== undefined && active(c) ? c : undefined;
  } catch {
    return {
      rev: 1,
      catalog: { agents: [], concurrency: { total: 1, per_agent: {} }, effort_descriptions: {} },
      awaiting: [],
      revs: {},
      unconnected: {},
    };
  }
}

export function saveCatalog(config: string, c: Cached) {
  let prior: Cached | undefined;
  try {
    prior = loadCatalog(config);
  } catch {
    /* A fresh response replaces the unreadable cache. */
  }
  persist(config, FILE, JSON.stringify(c, null, 2));
  if (prior) changedAgents(prior.catalog.agents, c.catalog.agents);
}

/** A hook the migration sets: an agent found without its adapter stays not connected until the server was told. */
let hold: (config: string, c: Cached) => void = () => {};
export const setHold = (f: typeof hold) => {
  hold = f;
};

/** The agents whose approval here no longer holds for `c`. */
export function stale(t: Trust, c: Cached): string[] {
  return Object.keys(t.agents).filter((name) => {
    const a = agentOf(c, name);
    if (a === undefined) return true;
    const pending = t.unreported[name];
    return (
      !approved(t, a) ||
      (c.awaiting.includes(name) && pending === undefined) ||
      (pending !== undefined && pending > 0 && pending !== commandRev(c, name))
    );
  });
}

/** Forget here what no longer holds for the catalog just read. */
export async function reconcile(config: string, c: Cached): Promise<void> {
  if (stale(loadPolicy(config).trust, c).length === 0) return;
  await updatePolicy(config, (p) => {
    for (const name of stale(p.trust, c)) forgetAgent(p.trust, name);
  });
}

/** Read the catalog from the server and keep it; approvals that no longer hold are forgotten. */
export async function pull(c: Client, config: string): Promise<Cached> {
  const read = parseCatalog(await c.call("GET", "/v1/worker/agents"));
  hold(config, read);
  let kept: Cached | undefined;
  try {
    kept = loadCatalog(config);
  } catch {
    kept = undefined;
  }
  if (JSON.stringify(kept) !== JSON.stringify(read)) saveCatalog(config, read);
  noteCatalog(config, read);
  await reconcile(config, read);
  return read;
}

/**
 * Tell the server each agent the ledger switched off that it was not told of
 * (`POST .../off`), marking it told. A server that does not answer leaves the
 * record untold for the next pass; the local record keeps the agent closed
 * meanwhile. The catalog after the last answer, kept.
 */
export async function tellOff(c: Client, config: string, read: Cached): Promise<Cached> {
  let now = read;
  for (const [name, reason] of untold(config)) {
    if (agentOf(now, name) === undefined) continue;
    try {
      const after = parseCatalog(
        await c.call("POST", `/v1/worker/agents/${segment(name)}/off`, {
          body: { reason: reason.split(/\r?\n/)[0]?.slice(0, 500) || "switched off" },
        }),
      );
      markTold(config, name);
      noteCatalog(config, after);
      hold(config, after);
      now = after;
    } catch {
      // The next pass tells it again.
    }
  }
  if (now !== read) {
    try {
      saveCatalog(config, now);
    } catch {
      // The next read keeps it.
    }
  }
  return now;
}

/** Tell the server of `name`'s allowed command `digest`; the catalog as it is after, when it took it. */
export async function reportApproval(
  c: Client,
  config: string,
  name: string,
  digest: string,
  rev: number,
): Promise<Cached | undefined> {
  const body: Record<string, unknown> = { digest };
  if (rev > 0) body.command_rev = rev;
  try {
    const now = parseCatalog(
      await c.call("POST", `/v1/worker/agents/${segment(name)}/approve`, { body }),
    );
    hold(config, now);
    return now;
  } catch {
    return undefined;
  }
}

/** Tell the server each command allowed here it was not told of yet; the catalog after that, kept. */
export async function tell(c: Client, config: string, read: Cached): Promise<Cached> {
  let trust: Trust;
  try {
    trust = loadPolicy(config).trust;
  } catch {
    trust = { folders: [], namespaces: [], agents: {}, unreported: {}, deploy: {} };
  }
  let now = read;
  const told: [string, string][] = [];
  for (const [name, rev] of Object.entries(trust.unreported)) {
    const a = agentOf(now, name);
    if (a === undefined || !approved(trust, a)) continue;
    const digest = commandDigest(a.command, a.name);
    if (now.awaiting.includes(name)) {
      const after = await reportApproval(c, config, name, digest, rev);
      if (after === undefined) continue;
      now = after;
    }
    told.push([name, digest]);
  }
  if (told.length > 0) {
    await updatePolicy(config, (p) => {
      for (const [n, d] of told) reported(p.trust, n, d);
    }).catch(() => {});
  }
  try {
    saveCatalog(config, now);
  } catch {
    // The next read keeps it.
  }
  return now;
}

/** What the executor will use: the server's catalog now, or the kept copy and why the server's was not read. */
export async function refresh(
  c: Client,
  config: string,
): Promise<[Cached | undefined, string | undefined]> {
  try {
    return [await tellOff(c, config, await tell(c, config, await pull(c, config))), undefined];
  } catch (e) {
    let kept: Cached | undefined;
    try {
      kept = loadCatalog(config);
    } catch {
      kept = undefined;
    }
    return [kept, (e as Error).message];
  }
}

const argv = (a: Agent) => [a.command.program, ...a.command.args];

/** The program and arguments of `a`, only when it is on and its command now is the one allowed here. */
export function launch(t: Trust, a: Agent): string[] {
  if (!a.enabled) throw new Error(`the agent ${a.name} is switched off`);
  if (!approved(t, a)) {
    throw new Error(
      `the command of the agent ${a.name} is not approved on this machine; allow it with \`hmu worker trust agent ${a.name}\``,
    );
  }
  return argv(a);
}

/** What a connection check may start: the command the web asked about, allowed here; else the reason. */
export function forCheck(
  c: Cached,
  t: Trust,
  agent: string,
  digest: string,
): string[] | "other" | "not_approved" {
  const a = agentOf(c, agent);
  if (a === undefined) return "other";
  if (commandDigest(a.command, a.name) !== digest || !approved(t, a)) return "not_approved";
  return argv(a);
}

/** The names `a`'s model switch may take for `model`: its id, then its other names. */
export function modelNames(a: Agent, model: string): string[] {
  const known = a.models.find((m) => m.id === model);
  return [model, ...(known?.aliases ?? [])];
}

/** The agents that may take work, in the catalog's order: on, allowed, connected, with a model on; else why none. */
export function eligible(c: Cached, t: Trust): Agent[] {
  let why: string | undefined;
  const out: Agent[] = [];
  for (const a of c.catalog.agents) {
    try {
      launch(t, a);
    } catch (e) {
      why ??= (e as Error).message;
      continue;
    }
    const off = c.unconnected[a.name];
    if (off !== undefined)
      why ??= `the agent ${a.name} is not connected (${(REASON_TEXT[off] ?? off).replace(/\.+$/, "")})`;
    else if (a.models.some((m) => usable(a.name, m))) out.push(a);
    else why ??= `the agent ${a.name} has no model switched on`;
  }
  if (out.length === 0) throw new Error(why ?? "the agent catalog of this machine has no agent");
  return out;
}

/** Just before `argv` starts for agent `name`: the catalog and the approvals now still launch exactly it. */
export function still(config: string, name: string, cmd: string[], model?: string): void {
  const gone = () => new Error(`the agent ${name} is no longer in this machine's catalog`);
  const c = activeCatalog(config);
  if (c === undefined) throw gone();
  const a = agentOf(c, name);
  if (a === undefined) throw gone();
  if (c.unconnected[name] || (model && !a.models.some((m) => m.id === model && usable(a.name, m))))
    throw new Error(`the routed model of ${name} is unavailable`);
  const now = launch(loadPolicy(config).trust, a);
  if (now.some((x, i) => cmd[i] !== x))
    throw new Error(
      `the command of the agent ${name} changed since it was chosen; it is not started`,
    );
}

/** What the terminal shows before the owner allows `a`'s command. */
export function shown(a: Agent): string {
  let out = `Agent ${JSON.stringify(a.name)} (${a.protocol}, family ${a.family}) would run on this machine as:\n  program:  ${a.command.program}\n`;
  a.command.args.forEach((arg, i) => {
    out += `  arg ${i + 1}:    ${arg}\n`;
  });
  out += `  command:  ${argv(a).join(" ")}\n  digest:   ${commandDigest(a.command, a.name)}\n`;
  return out;
}
