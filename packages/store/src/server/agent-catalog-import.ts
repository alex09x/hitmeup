/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A machine brings the agents of its old files (recipes, models.json,
// routing.json) into its catalog (hitmeup-store
// server/agent_catalog_import.rs). Their commands were already run there, so
// they come approved. It is repeatable: an agent name is brought once, and
// what the web set since (an edit, a deletion, the limits) stays.
//
// One thing of an agent brought before follows the machine: a command whose
// adapter the machine did not find (it said so as the agent's last check)
// and that is still the very command brought (the digest and the command
// revision the migration recorded), approved, becomes the same adapter where
// the machine now finds it. The agent's other fields stay; a command the web
// set, even to the same digest again, is never replaced.

import type { Agent, Catalog, Command } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { transaction } from "../tx.ts";
import {
  approved,
  type Brought,
  checked,
  cloneCatalog,
  commandRev,
  digestOf,
  liveWorker,
  load,
  type StoredCatalog,
  sameCommand,
  save,
} from "./agent-catalog.ts";
import { type AgentCheck, all } from "./agent-check-end.ts";
import { lastResult } from "./agent-checks.ts";
import type { ServerDb } from "./index.ts";

/** The file name of a program path, as Rust's `Path::file_name` gives it. */
function fileName(program: string): string | null {
  // Its components skip empty and `.` parts; a last `..` has no file name.
  const parts = program.split("/").filter((p, i) => p !== "" && (p !== "." || i === 0));
  const last = parts.pop();
  return last === undefined || last === "." || last === ".." ? null : last;
}

/**
 * The command of an agent brought before is the placeholder the migration
 * recorded for its adapter, and `brought` is that adapter found: same
 * program name and arguments, the command still the approved one set by the
 * migration at the revision it recorded, and its last result found the
 * program missing or not runnable.
 */
function foundAgain(
  s: StoredCatalog,
  checks: readonly AgentCheck[],
  now: Agent,
  brought: Command,
): boolean {
  const digest = digestOf(now);
  const b = s.brought.get(now.name);
  const placeholder =
    b !== undefined &&
    b.digest === digest &&
    b.command_rev > 0 &&
    b.command_rev === commandRev(s, now.name);
  // A check that expired since found nothing: the program is still missing.
  const r = lastResult(checks, now.name, digest)?.result;
  const missing =
    r != null && !r.answered && (r.reason === "program_missing" || r.reason === "not_executable");
  return (
    placeholder &&
    !sameCommand(now.command, brought) &&
    fileName(now.command.program) === fileName(brought.program) &&
    now.command.args.length === brought.args.length &&
    now.command.args.every((a, i) => a === brought.args[i]) &&
    approved(s, now) &&
    missing
  );
}

/**
 * Import `from` into the live machine's catalog. Nothing new: the catalog as
 * it is, at the same revision.
 */
export function importWorkerCatalog(
  db: ServerDb,
  worker: string,
  from: Catalog,
  now: number,
): StoredCatalog {
  checked(from);
  const source = cloneCatalog(from);
  return write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      if (!liveWorker(tx, worker, null)) throw new StoreError({ kind: "forbidden" });
      const s = load(tx, worker);
      const first = s.rev === 0;
      let changed = false;
      let next = s.catalog.agents.reduce((m, a) => Math.max(m, a.position + 1), 0);
      const checks = all(tx, worker);
      // The revision a command set here gets: `save` takes the next one.
      const setAt = s.rev + 1;
      const brought = (a: Agent): Brought => ({ digest: digestOf(a), command_rev: setAt });
      const agents = [...source.agents].sort((a, b) => a.position - b.position);
      for (const a of agents) {
        if (s.imported.has(a.name)) {
          const i = s.catalog.agents.findIndex(
            (o) => o.name === a.name && foundAgain(s, checks, o, a.command),
          );
          const at = s.catalog.agents[i];
          if (at !== undefined) {
            at.command = a.command;
            s.approvals.set(a.name, digestOf(a));
            s.brought.set(a.name, brought(a));
            changed = true;
          }
          continue;
        }
        s.imported.add(a.name);
        changed = true;
        const digest = digestOf(a);
        const own = s.catalog.agents.find((o) => o.name === a.name);
        if (own !== undefined) {
          // The web made this agent first: only the very same command counts
          // as the machine's own.
          if (sameCommand(own.command, a.command)) s.approvals.set(a.name, digest);
          continue;
        }
        a.position = next;
        next += 1;
        s.approvals.set(a.name, digest);
        s.brought.set(a.name, brought(a));
        const limits = s.catalog.concurrency.per_agent;
        const n = Object.hasOwn(source.concurrency.per_agent, a.name)
          ? source.concurrency.per_agent[a.name]
          : undefined;
        if (n !== undefined && !Object.hasOwn(limits, a.name)) {
          Object.defineProperty(limits, a.name, {
            value: n,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        s.catalog.agents.push(a);
      }
      // The effort descriptions are the machine's while there are none.
      if (
        Object.keys(s.catalog.effort_descriptions).length === 0 &&
        Object.keys(source.effort_descriptions).length > 0
      ) {
        s.catalog.effort_descriptions = source.effort_descriptions;
        changed = true;
      }
      // The total is the machine's only while the web never set one.
      if (first && s.catalog.concurrency.total !== source.concurrency.total) {
        s.catalog.concurrency.total = source.concurrency.total;
        changed = true;
      }
      if (!changed) return s;
      checked(s.catalog);
      save(tx, s, now);
      return s;
    }),
  );
}
