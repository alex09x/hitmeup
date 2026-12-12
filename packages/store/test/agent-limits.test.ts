/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The stored limits report of a machine's agents, and the migration that
// adds its table to a server file the earlier schema wrote.

import { expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentLimitsReport } from "@hitmeup/proto";
import { close, open, read, write } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { SERVER } from "../src/schema/index.ts";
import { putWorkerCatalog } from "../src/server/agent-catalog.ts";
import { putAgentLimits, workerAgentLimits } from "../src/server/agent-limits.ts";
import { openServer } from "../src/server/index.ts";
import { agent, catalog, machine } from "./catalog-support.ts";
import { tempDir, thrown } from "./support.ts";

const entry = (left: number) => ({
  subscription: {
    weekly_left: left,
    resets_at: 1_800_000_000,
    pace_per_hour: 1,
    forecast_left: 5,
    floor: 10,
  },
  runs_24h: { total: 0, by_role: { build: 0, fix: 0, review: 0 }, by_project: {} },
});
const report = (...names: string[]): AgentLimitsReport => ({
  at: 7,
  agents: Object.fromEntries(names.map((n) => [n, entry(50)])),
});

test("a report is kept per agent, replaced as a whole and refused for an unknown agent", () => {
  const { db, worker } = machine();
  putWorkerCatalog(db, "A1", worker, 0, catalog([agent("claude", 0), agent("codex", 1)]), 5);
  putAgentLimits(db, worker, report("claude", "codex"), 6);
  expect([...workerAgentLimits(db, worker).keys()].sort()).toEqual(["claude", "codex"]);
  putAgentLimits(db, worker, report("codex"), 7);
  expect([...workerAgentLimits(db, worker).keys()]).toEqual(["codex"]);
  expect(thrown(() => putAgentLimits(db, worker, report("codex", "ghost"), 8)).kind).toBe(
    "not_found",
  );
  expect(workerAgentLimits(db, worker).get("codex")).toEqual(entry(50));
});

test("deleting an agent removes its stored report", () => {
  const { db, worker } = machine();
  putWorkerCatalog(db, "A1", worker, 0, catalog([agent("claude", 0), agent("codex", 1)]), 5);
  putAgentLimits(db, worker, report("claude", "codex"), 6);
  putWorkerCatalog(db, "A1", worker, 1, catalog([agent("claude", 0)]), 7);
  expect([...workerAgentLimits(db, worker).keys()]).toEqual(["claude"]);
});

test("the migration applies to a file of the earlier schema and keeps its data", () => {
  const last = SERVER[SERVER.length - 1]?.[0] ?? 0;
  const path = join(tempDir(), "server.db");
  const c = open(path);
  try {
    migrate.run(c, path, SERVER.slice(0, -1));
    expect(
      c.query("SELECT 1 FROM sqlite_master WHERE name='worker_agent_limits'").get(),
    ).toBeNull();
    c.query(
      "INSERT INTO accounts(id, username, display_name, created_at) VALUES ('A1','alice','alice',1)",
    ).run();
  } finally {
    c.close();
  }
  const db = openServer(path);
  const seen = read(db, (r) => ({
    version: migrate.currentVersion(r),
    accounts: r.query("SELECT id FROM accounts").all(),
    table: r.query("SELECT 1 FROM sqlite_master WHERE name='worker_agent_limits'").get(),
  }));
  expect(seen.version).toBe(last);
  expect(seen.accounts).toEqual([{ id: "A1" }]);
  expect(seen.table).not.toBeNull();
  write(db, () => {});
  close(db);
});
