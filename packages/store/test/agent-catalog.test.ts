/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent catalog of a machine: revisions, approvals by command digest,
// names people choose, and the migration from the machine's old files
// (hitmeup-store server/agent_catalog.rs, agent_catalog_import.rs).

import { describe, expect, test } from "bun:test";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { read } from "../src/conn.ts";
import {
  approved,
  approveWorkerAgent,
  putWorkerCatalog,
  workerCatalog,
  workerCatalogRevs,
} from "../src/server/agent-catalog.ts";
import { importWorkerCatalog } from "../src/server/agent-catalog-import.ts";
import { noteAgentCheck } from "../src/server/agent-check-note.ts";
import { agent, catalog, machine } from "./catalog-support.ts";
import { thrown } from "./support.ts";

const digest = (a: Agent) => commandDigest(a.command, a.name);

describe("the catalog", () => {
  test("revisions, the owner, and a catalog that breaks a rule", () => {
    const { db, worker } = machine();
    expect(workerCatalog(db, worker).rev).toBe(0);
    expect(workerCatalog(db, worker).catalog.concurrency.total).toBe(4);
    const one = catalog([agent("claude", 0)]);
    expect(thrown(() => putWorkerCatalog(db, "A2", worker, 0, one, 5)).kind).toBe("forbidden");
    const s = putWorkerCatalog(db, "A1", worker, 0, one, 5);
    expect([s.rev, s.updated_at, s.command_revs.get("claude")]).toEqual([1, 5, 1]);
    expect(thrown(() => putWorkerCatalog(db, "A1", worker, 0, one, 6)).detail).toEqual({
      kind: "stale",
      rev: 1,
    });
    const twice = catalog([agent("claude", 0), agent("claude", 1)]);
    expect(thrown(() => putWorkerCatalog(db, "A1", worker, 1, twice, 6)).detail).toEqual({
      kind: "invalid",
      message: "Agent names and positions are unique.",
    });
    expect(workerCatalogRevs(db, "A1").get(worker)).toBe(1);
  });

  test("an approval holds only for the command it was given for", () => {
    const { db, worker } = machine();
    const a = agent("claude", 0);
    putWorkerCatalog(db, "A1", worker, 0, catalog([a]), 5);
    expect(thrown(() => approveWorkerAgent(db, worker, "nope", digest(a), null, 6)).kind).toBe(
      "not_found",
    );
    expect(
      thrown(() => approveWorkerAgent(db, worker, "claude", "0".repeat(64), null, 6)).kind,
    ).toBe("stale");
    const s = approveWorkerAgent(db, worker, "claude", digest(a), 1, 6);
    expect(approved(s, a)).toBe(true);
    // Approving again changes nothing.
    expect(approveWorkerAgent(db, worker, "claude", digest(a), 1, 7).rev).toBe(2);
    // A changed command loses the approval; set back, it is a new command.
    const b = { ...a, command: { program: "/opt/claude-acp", args: [] } };
    putWorkerCatalog(db, "A1", worker, 2, catalog([b]), 8);
    const back = putWorkerCatalog(db, "A1", worker, 3, catalog([a]), 9);
    expect(approved(back, a)).toBe(false);
    expect(back.command_revs.get("claude")).toBe(4);
    // An approval for the command as it was read at revision 1 is refused.
    expect(thrown(() => approveWorkerAgent(db, worker, "claude", digest(a), 1, 10)).kind).toBe(
      "stale",
    );
    expect(approved(approveWorkerAgent(db, worker, "claude", digest(a), 4, 10), a)).toBe(true);
  });

  test("names people choose, like __proto__, stay plain keys", () => {
    const { db, worker } = machine();
    const a = agent("__proto__", 0);
    putWorkerCatalog(db, "A1", worker, 0, catalog([a], [["__proto__", 2]]), 5);
    approveWorkerAgent(db, worker, "__proto__", digest(a), null, 6);
    const s = workerCatalog(db, worker);
    expect(Object.hasOwn(s.catalog.concurrency.per_agent, "__proto__")).toBe(true);
    expect(s.catalog.concurrency.per_agent.__proto__).toBe(2);
    expect(s.approvals.get("__proto__")).toBe(digest(a));
    const stored = read(db, (c) =>
      c.query<{ approvals: string }, []>("SELECT approvals FROM worker_catalogs").get(),
    );
    expect(Object.keys(JSON.parse(stored?.approvals ?? "{}"))).toEqual(["__proto__"]);
  });
});

describe("the migration from the machine", () => {
  test("agents come approved, once; what the web set stays", () => {
    const { db, worker } = machine();
    const from = catalog([agent("claude", 0), agent("codex", 1)], [["codex", 1]], 3);
    const s = importWorkerCatalog(db, worker, from, 5);
    expect(s.catalog.agents.map((a) => a.name)).toEqual(["claude", "codex"]);
    expect(s.catalog.agents.every((a) => approved(s, a))).toBe(true);
    expect([s.catalog.concurrency.total, s.catalog.concurrency.per_agent.codex]).toEqual([3, 1]);
    // Again: nothing new, the same revision.
    expect(importWorkerCatalog(db, worker, from, 6).rev).toBe(s.rev);
    // The web deletes codex and sets the total: a later migration keeps both.
    putWorkerCatalog(db, "A1", worker, s.rev, catalog([agent("claude", 0)], [], 5), 7);
    const later = importWorkerCatalog(db, worker, from, 8);
    expect(later.catalog.agents.map((a) => a.name)).toEqual(["claude"]);
    expect(later.catalog.concurrency.total).toBe(5);
  });

  test("an adapter found again replaces the missing one brought", () => {
    const { db, worker } = machine();
    const missing = agent("claude", 0, "/missing/claude-agent-acp");
    let s = importWorkerCatalog(db, worker, catalog([missing]), 5);
    // Not yet known missing: a migration with the found adapter keeps it.
    const found = agent("claude", 0, "/usr/local/bin/claude-agent-acp");
    expect(importWorkerCatalog(db, worker, catalog([found]), 6).rev).toBe(s.rev);
    noteAgentCheck(
      db,
      worker,
      "claude",
      digest(missing),
      { answered: false, models: [], efforts: [], reason: "program_missing" },
      7,
    );
    s = importWorkerCatalog(db, worker, catalog([found]), 8);
    expect(s.catalog.agents[0]?.command.program).toBe("/usr/local/bin/claude-agent-acp");
    expect(approved(s, found)).toBe(true);
    // Another program name is never taken for it.
    const other = agent("claude", 0, "/usr/bin/other-acp");
    expect(importWorkerCatalog(db, worker, catalog([other]), 9).rev).toBe(s.rev);
  });
});
