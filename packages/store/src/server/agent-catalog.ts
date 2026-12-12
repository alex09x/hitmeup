/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent catalog of each enrolled machine (hitmeup-store
// server/agent_catalog.rs). One revision covers the whole catalog. A command
// runs only once the machine approved its digest (agent name plus program
// and arguments): a changed command loses the approval. Each agent's command
// keeps the revision it was last set at, so an approval the machine gives
// for a command it read earlier is refused even when the same command was
// set again since.

import type { Database } from "bun:sqlite";
import {
  type Agent,
  type Catalog,
  CatalogShape,
  type Command,
  catalogError,
  catalogToWire,
  commandDigest,
  jsonMap,
} from "@hitmeup/proto";
import { z } from "zod";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { transaction } from "../tx.ts";
import type { ServerDb } from "./index.ts";

/** Parallel Runs of a machine whose catalog was never set. */
export const DEFAULT_TOTAL = 4;

/** The command a migration from the machine brought for an agent. */
export interface Brought {
  digest: string;
  command_rev: number;
}

/** A machine's catalog as stored, with what was approved on the machine. */
export interface StoredCatalog {
  worker_id: string;
  /** Revision of the whole catalog; 0 before its first change. */
  rev: number;
  /** Agents (by position) and limits. */
  catalog: Catalog;
  /** Agent name → the command digest the machine approved. */
  approvals: Map<string, string>;
  /**
   * Agent names a migration on the machine already brought: it never brings
   * them again, so a web edit or deletion stays.
   */
  imported: Set<string>;
  /** Agent name → the revision at which its command (or name) was last set. */
  command_revs: Map<string, number>;
  /** Agent name → the command a migration brought for it, as it was set. */
  brought: Map<string, Brought>;
  /** Last change, unix ms. */
  updated_at: number | null;
}

function empty(worker: string): StoredCatalog {
  return {
    worker_id: worker,
    rev: 0,
    catalog: {
      agents: [],
      concurrency: { total: DEFAULT_TOTAL, per_agent: Object.create(null) },
      effort_descriptions: {},
    },
    approvals: new Map(),
    imported: new Set(),
    command_revs: new Map(),
    brought: new Map(),
    updated_at: null,
  };
}

/** Whether two commands are the same program with the same arguments. */
export function sameCommand(a: Command, b: Command): boolean {
  return (
    a.program === b.program &&
    a.args.length === b.args.length &&
    a.args.every((x, i) => x === b.args[i])
  );
}

/** The digest of `agent`'s command as it is now. */
export const digestOf = (agent: Agent) => commandDigest(agent.command, agent.name);

/** The revision at which `name`'s command was last set; 0: not known. */
export function commandRev(s: StoredCatalog, name: string): number {
  return s.command_revs.get(name) ?? 0;
}

/** Whether the machine approved this agent's command as it is now. */
export function approved(s: StoredCatalog, agent: Agent): boolean {
  return s.approvals.get(agent.name) === digestOf(agent);
}

/** The agent of this name. */
export function agentOf(s: StoredCatalog, name: string): Agent | undefined {
  return s.catalog.agents.find((a) => a.name === name);
}

/** Keep only approvals of commands that are still exactly the same. */
function retainApprovals(s: StoredCatalog): void {
  const current = new Map(s.catalog.agents.map((a) => [a.name, digestOf(a)] as const));
  for (const [name, d] of s.approvals) if (current.get(name) !== d) s.approvals.delete(name);
}

/**
 * Give each agent whose command is not the one `before` had for its name the
 * revision `rev`; forget the names that are gone.
 */
function markCommands(s: StoredCatalog, before: StoredCatalog, rev: number): void {
  const next = new Map<string, number>();
  for (const a of s.catalog.agents) {
    const old = agentOf(before, a.name);
    const kept = before.command_revs.get(a.name);
    next.set(a.name, old && sameCommand(old.command, a.command) && kept !== undefined ? kept : rev);
  }
  s.command_revs = next;
}

/** A map as a JSON object with sorted keys, as Rust's BTreeMap writes it. */
function mapJson<V>(m: Map<string, V>): string {
  const out: Record<string, V> = Object.create(null);
  for (const k of [...m.keys()].sort()) {
    Object.defineProperty(out, k, { value: m.get(k), enumerable: true });
  }
  return JSON.stringify(out);
}

const toMap = <V>(o: Record<string, V>) => new Map(Object.entries(o));
const BroughtSchema = z.strictObject({ digest: z.string(), command_rev: z.number().int() });

function fromJson<T>(schema: z.ZodType<T>, s: string): T {
  let v: unknown;
  try {
    v = JSON.parse(s);
  } catch (e) {
    throw new StoreError({ kind: "invalid", message: `agent catalog: ${String(e)}` });
  }
  const r = schema.safeParse(v);
  if (!r.success) {
    throw new StoreError({ kind: "invalid", message: `agent catalog: ${r.error.message}` });
  }
  return r.data;
}

/** The machine is enrolled and not revoked, and its owner is enabled. */
export function liveWorker(c: Database, worker: string, account: string | null): boolean {
  return (
    c
      .query(
        `SELECT 1 FROM workers w JOIN accounts a ON a.id=w.account_id
        WHERE w.id=?1 AND (?2 IS NULL OR w.account_id=?2)
        AND w.revoked_at IS NULL AND a.disabled_at IS NULL`,
      )
      .get(worker, account) !== null
  );
}

interface CatalogRow {
  rev: number;
  catalog: string;
  approvals: string;
  imported: string;
  updated_at: number;
  command_revs: string;
  brought: string;
}

export function load(c: Database, worker: string): StoredCatalog {
  const r = c
    .query<CatalogRow, [string]>(
      `SELECT rev,catalog,approvals,imported,updated_at,command_revs,brought
            FROM worker_catalogs WHERE worker_id=?1`,
    )
    .get(worker);
  if (r === null) return empty(worker);
  return {
    worker_id: worker,
    rev: r.rev,
    catalog: fromJson(CatalogShape, r.catalog),
    approvals: toMap(fromJson(jsonMap(z.string()), r.approvals)),
    imported: new Set(fromJson(z.array(z.string()), r.imported)),
    command_revs: toMap(fromJson(jsonMap(z.number().int()), r.command_revs)),
    brought: toMap(fromJson(jsonMap(BroughtSchema), r.brought)),
    updated_at: r.updated_at,
  };
}

/** Write `s` as the next revision. */
export function save(c: Database, s: StoredCatalog, now: number): void {
  s.catalog.agents.sort((a, b) => a.position - b.position);
  retainApprovals(s);
  const before = load(c, s.worker_id);
  s.rev += 1;
  markCommands(s, before, s.rev);
  s.updated_at = now;
  c.query(
    `INSERT INTO worker_catalogs(worker_id,rev,catalog,approvals,imported,updated_at,
        command_revs,brought) VALUES(?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(worker_id) DO UPDATE SET
        rev=excluded.rev,catalog=excluded.catalog,approvals=excluded.approvals,
        imported=excluded.imported,updated_at=excluded.updated_at,
        command_revs=excluded.command_revs,brought=excluded.brought`,
  ).run(
    s.worker_id,
    s.rev,
    JSON.stringify(catalogToWire(s.catalog)),
    mapJson(s.approvals),
    JSON.stringify([...s.imported].sort()),
    now,
    mapJson(s.command_revs),
    mapJson(s.brought),
  );
  // The checks of agents that are gone go with them.
  c.query(
    `DELETE FROM worker_agent_checks WHERE worker_id=?1
        AND agent NOT IN (SELECT value FROM json_each(?2))`,
  ).run(s.worker_id, JSON.stringify(s.catalog.agents.map((a) => a.name)));
  // So do their limits reports.
  c.query(
    `DELETE FROM worker_agent_limits WHERE worker_id=?1
        AND agent NOT IN (SELECT value FROM json_each(?2))`,
  ).run(s.worker_id, JSON.stringify(s.catalog.agents.map((a) => a.name)));
}

/** The catalog of a machine (empty at revision 0 before its first change). */
export function workerCatalog(db: ServerDb, worker: string): StoredCatalog {
  return read(db, (c) => load(c, worker));
}

/**
 * A change counter of each of the account's live machines: its catalog
 * revision plus its count of check changes (0 without a catalog). Both only
 * grow, so a stream compares them to tell an open page of any change.
 */
export function workerCatalogRevs(db: ServerDb, account: string): Map<string, number> {
  return read(db, (c) => {
    const rows = c
      .query<{ id: string; n: number }, [string]>(
        `SELECT w.id AS id, COALESCE(k.rev+k.checks_rev,0) AS n FROM workers w
                LEFT JOIN worker_catalogs k ON k.worker_id=w.id
                WHERE w.account_id=?1 AND w.revoked_at IS NULL ORDER BY w.id`,
      )
      .all(account);
    return new Map(rows.map((r) => [r.id, r.n] as const));
  });
}

/**
 * A copy of `catalog` the store may change. Through the schema, not
 * structuredClone: per-agent limits stay a prototype-free map of names.
 */
export function cloneCatalog(catalog: Catalog): Catalog {
  return CatalogShape.parse(catalogToWire(catalog));
}

/** A catalog that breaks a rule, refused with the rule's words. */
export function checked(catalog: Catalog): void {
  const e = catalogError(catalog);
  if (e !== undefined) throw new StoreError({ kind: "invalid", message: e });
}

/**
 * Replace the catalog of the account's live machine, decided on revision
 * `ifRev`. Approvals stay only for unchanged commands. Another account's or
 * a revoked machine is `forbidden`; another revision is `stale`.
 */
export function putWorkerCatalog(
  db: ServerDb,
  account: string,
  worker: string,
  ifRev: number,
  catalog: Catalog,
  now: number,
): StoredCatalog {
  checked(catalog);
  return write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      if (!liveWorker(tx, worker, account)) throw new StoreError({ kind: "forbidden" });
      const s = load(tx, worker);
      if (s.rev !== ifRev) throw new StoreError({ kind: "stale", rev: s.rev });
      s.catalog = cloneCatalog(catalog);
      save(tx, s, now);
      return s;
    }),
  );
}

/**
 * The machine owner allowed agent `name`'s command with this digest on the
 * machine. A digest that is not the command's now is `stale`, and so is one
 * given for the command as set at `commandRev` when it was set again since,
 * even to the same command; an unknown agent is `not_found`.
 */
export function approveWorkerAgent(
  db: ServerDb,
  worker: string,
  name: string,
  digest: string,
  atRev: number | null,
  now: number,
): StoredCatalog {
  return write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      if (!liveWorker(tx, worker, null)) throw new StoreError({ kind: "forbidden" });
      const s = load(tx, worker);
      const agent = agentOf(s, name);
      if (agent === undefined) throw new StoreError({ kind: "not_found" });
      const setAgain = atRev !== null && atRev !== commandRev(s, name);
      if (commandDigest(agent.command, name) !== digest || setAgain) {
        throw new StoreError({ kind: "stale", rev: s.rev });
      }
      if (approved(s, agent)) return s;
      s.approvals.set(name, digest);
      save(tx, s, now);
      return s;
    }),
  );
}

/**
 * The machine switched its agent `name` off (its API budget or key is gone):
 * the agent is set to disabled, as an owner edit would, in a new revision. An
 * agent without the `api_key` setting is `invalid`, an unknown one `not_found`;
 * one that is off already keeps the revision.
 */
export function disableWorkerAgent(
  db: ServerDb,
  worker: string,
  name: string,
  now: number,
): StoredCatalog {
  return write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      if (!liveWorker(tx, worker, null)) throw new StoreError({ kind: "forbidden" });
      const s = load(tx, worker);
      const agent = agentOf(s, name);
      if (agent === undefined) throw new StoreError({ kind: "not_found" });
      if (agent.api_key === undefined) {
        throw new StoreError({
          kind: "invalid",
          message: `the agent ${name} has no api_key setting; a machine switches off only an agent by API key`,
        });
      }
      if (!agent.enabled) return s;
      agent.enabled = false;
      save(tx, s, now);
      return s;
    }),
  );
}
