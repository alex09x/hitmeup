/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The migration brought to the server (crates/hmu/src/worker_migrate_send.rs):
// at a pass, only when it changed since it was last brought. The machine
// allows the commands the server took as they were brought; an agent whose
// adapter is missing is told as not connected, and the report is kept until
// the server took it.

import { createHash } from "node:crypto";
import { type Client, ClientError, files, segment } from "@hitmeup/client";
import { type Agent, canonicalJson, commandDigest, type Reason } from "@hitmeup/proto";
import {
  agentOf,
  type Cached,
  commandRev,
  parseCatalog,
  saveCatalog,
  setHold,
} from "./worker-catalog.ts";
import { CHECK_LIMIT_MS, check } from "./worker-chat.ts";
import { type Plan, plan } from "./worker-migrate.ts";
import { approve, approved, reported, updatePolicy } from "./worker-policy.ts";
import { persist, stateDir } from "./worker-state.ts";

type Var = (k: string) => string | undefined;

// Bringing it to the server.

const FILE = "migration.json";
interface Brought {
  digest?: string;
  pending: Record<string, { digest: string; reason: Reason }>;
}

function loadBrought(config: string): Brought {
  try {
    const v = files.loadJson(stateDir(config), FILE) as Partial<Brought> | undefined;
    return { ...(v?.digest !== undefined ? { digest: v.digest } : {}), pending: v?.pending ?? {} };
  } catch {
    return { pending: {} };
  }
}

const storeBrought = (config: string, b: Brought) =>
  persist(
    config,
    FILE,
    JSON.stringify(
      {
        ...(b.digest ? { digest: b.digest } : {}),
        ...(Object.keys(b.pending).length > 0 ? { pending: b.pending } : {}),
      },
      null,
      2,
    ),
  );

/** The agents of `read` whose missing adapter the server was not told of yet are not connected. */
export function hold(config: string, read: Cached): void {
  for (const [name, p] of Object.entries(loadBrought(config).pending)) {
    const a = agentOf(read, name);
    if (a !== undefined && commandDigest(a.command, name) === p.digest)
      read.unconnected[name] ??= p.reason;
  }
}
setHold(hold);

const planDigest = (p: Plan) =>
  createHash("sha256")
    .update(canonicalJson({ catalog: p.catalog, missing: p.missing }))
    .digest("hex");

/** The agents of `p` the server holds with the very command brought, approved. */
const taken = (p: Plan, read: Cached) =>
  p.catalog.agents
    .map((a) => agentOf(read, a.name))
    .filter(
      (s): s is Agent =>
        s !== undefined &&
        JSON.stringify(s.command) ===
          JSON.stringify(p.catalog.agents.find((a) => a.name === s.name)?.command),
    )
    .filter((s) => !read.awaiting.includes(s.name));

async function found(c: Client, name: string, digest: string, result: unknown): Promise<void> {
  await c.call("POST", `/v1/worker/agents/${segment(name)}/found`, { body: { digest, result } });
}

async function report(c: Client, config: string, b: Brought): Promise<void> {
  for (const [name, p] of Object.entries(b.pending)) {
    try {
      await found(c, name, p.digest, {
        answered: false,
        models: [],
        efforts: [],
        reason: p.reason,
      });
    } catch (e) {
      if (!(e instanceof ClientError && (e.server?.status === 404 || e.server?.status === 409)))
        throw e;
    }
    delete b.pending[name];
    storeBrought(config, b);
  }
}

/** Bring the old files to the server, once per content: how many agents were brought; undefined when nothing was. */
export async function migrate(c: Client, config: string, v: Var): Promise<number | undefined> {
  const b = loadBrought(config);
  await report(c, config, b);
  const p = plan(config, v);
  if (p === undefined) return undefined;
  const want = planDigest(p);
  if (b.digest === want) return undefined;
  for (const [name, reason] of Object.entries(p.missing)) {
    const a = p.catalog.agents.find((x) => x.name === name);
    if (a !== undefined) b.pending[name] = { digest: commandDigest(a.command, name), reason };
  }
  storeBrought(config, b);
  const read = parseCatalog(await c.call("POST", "/v1/worker/agents/import", { body: p.catalog }));
  const took = taken(p, read).map((a) => a.name);
  for (const name of Object.keys(b.pending)) if (!took.includes(name)) delete b.pending[name];
  storeBrought(config, b);
  hold(config, read);
  saveCatalog(config, read);
  const agents = taken(p, read);
  if (agents.length > 0) {
    await updatePolicy(config, (pol) => {
      for (const a of agents) {
        if (!approved(pol.trust, a))
          reported(pol.trust, a.name, approve(pol.trust, a, commandRev(read, a.name)));
      }
    });
  }
  await report(c, config, b);
  // An adapter found runnable since, that the server still shows missing: checked now.
  const stale = taken(p, read).filter(
    (a) => p.missing[a.name] === undefined && read.unconnected[a.name] !== undefined,
  );
  for (const a of stale) {
    const digest = commandDigest(a.command, a.name);
    const result = await check(config, a.name, digest, CHECK_LIMIT_MS);
    await found(c, a.name, digest, result);
    if (
      !result.answered &&
      (result.reason === "program_missing" || result.reason === "not_executable")
    )
      read.unconnected[a.name] = result.reason;
    else delete read.unconnected[a.name];
  }
  if (stale.length > 0) saveCatalog(config, read);
  b.digest = want;
  storeBrought(config, b);
  return p.catalog.agents.length;
}
