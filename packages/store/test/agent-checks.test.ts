/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Connection checks of the catalog's agents (hitmeup-store
// server/agent_checks.rs, agent_check_end.rs, agent_check_note.rs).

import { describe, expect, test } from "bun:test";
import { type CheckResult, commandDigest } from "@hitmeup/proto";
import { read } from "../src/conn.ts";
import { approveWorkerAgent, putWorkerCatalog } from "../src/server/agent-catalog.ts";
import {
  CHANGED_REASON,
  SILENT_REASON,
  UNTAKEN_REASON,
  UNTAKEN_TTL_MS,
} from "../src/server/agent-check-end.ts";
import { noteAgentCheck } from "../src/server/agent-check-note.ts";
import {
  agentChecks,
  createAgentCheck,
  expireAgentChecks,
  finishAgentCheck,
  takeAgentCheck,
} from "../src/server/agent-checks.ts";
import { agent, catalog, machine } from "./catalog-support.ts";
import { thrown } from "./support.ts";

const ok: CheckResult = {
  answered: true,
  version: "1.0.0",
  models: [{ id: "opus", name: "" }],
  efforts: [],
};

function approvedMachine() {
  const m = machine();
  const a = agent("claude", 0);
  const d = commandDigest(a.command, a.name);
  putWorkerCatalog(m.db, "A1", m.worker, 0, catalog([a]), 5);
  return { ...m, a, d };
}

describe("connection checks", () => {
  test("asked, taken once, answered once", () => {
    const { db, worker, a, d } = approvedMachine();
    expect(createAgentCheck(db, "A1", worker, { agent: "claude", digest: d }, 10)).toEqual({
      awaiting_approval: true,
    });
    approveWorkerAgent(db, worker, "claude", d, null, 11);
    expect(
      thrown(() => createAgentCheck(db, "A2", worker, { agent: "claude", digest: d }, 12)).kind,
    ).toBe("forbidden");
    expect(
      thrown(() =>
        createAgentCheck(db, "A1", worker, { agent: "claude", digest: "0".repeat(64) }, 12),
      ).kind,
    ).toBe("stale");
    const made = createAgentCheck(db, "A1", worker, { agent: "claude", digest: d }, 12);
    if (!("created" in made)) throw new Error("expected a new check");
    expect(createAgentCheck(db, "A1", worker, { agent: "claude", digest: d }, 13)).toEqual({
      open: made.created,
    });
    const taken = takeAgentCheck(db, worker, 14);
    expect([taken.changed, taken.next?.check.state, taken.next?.agent]).toEqual([true, "taken", a]);
    expect(takeAgentCheck(db, worker, 15)).toEqual({ changed: false, next: null });
    const done = finishAgentCheck(db, worker, made.created.id, ok, 16);
    expect("finished" in done && done.finished.result).toEqual(ok);
    expect("again" in finishAgentCheck(db, worker, made.created.id, ok, 17)).toBe(true);
    const other = { ...ok, version: "2.0.0" };
    expect("not_open" in finishAgentCheck(db, worker, made.created.id, other, 18)).toBe(true);
    expect(finishAgentCheck(db, worker, "nope", ok, 18)).toEqual({ missing: true });
    // The stored result is the JSON a Rust server writes.
    const stored = read(db, (c) =>
      c.query<{ result: string }, []>("SELECT result FROM worker_agent_checks").get(),
    );
    expect(JSON.parse(stored?.result ?? "{}")).toEqual({
      answered: true,
      version: "1.0.0",
      models: [{ id: "opus" }],
    });
  });

  test("checks nobody takes or answers expire with their reason", () => {
    const { db, worker, d } = approvedMachine();
    approveWorkerAgent(db, worker, "claude", d, null, 6);
    createAgentCheck(db, "A1", worker, { agent: "claude", digest: d }, 10);
    expect(expireAgentChecks(db, null, 10 + UNTAKEN_TTL_MS)).toEqual([worker]);
    expect(agentChecks(db, worker).map((k) => [k.state, k.reason])).toEqual([
      ["expired", UNTAKEN_REASON],
    ]);
    createAgentCheck(db, "A1", worker, { agent: "claude", digest: d }, 1_000_000);
    takeAgentCheck(db, worker, 1_000_001);
    expect(expireAgentChecks(db, worker, 1_000_001 + 5 * 60_000)).toEqual([worker]);
    expect(agentChecks(db, worker).map((k) => k.reason)).toEqual([SILENT_REASON]);
  });

  test("a command changed after the ask ends the check; one not approved never runs", () => {
    const { db, worker, a, d } = approvedMachine();
    approveWorkerAgent(db, worker, "claude", d, null, 6);
    createAgentCheck(db, "A1", worker, { agent: "claude", digest: d }, 10);
    const b = { ...a, command: { program: "/opt/claude-acp", args: [] } };
    putWorkerCatalog(db, "A1", worker, 2, catalog([b]), 11);
    const t = takeAgentCheck(db, worker, 12);
    expect([t.changed, t.next]).toEqual([true, null]);
    expect(agentChecks(db, worker).map((k) => k.reason)).toEqual([CHANGED_REASON]);
    // The new command, not approved, ends as a refused check.
    const d2 = commandDigest(b.command, b.name);
    expect(createAgentCheck(db, "A1", worker, { agent: "claude", digest: d2 }, 13)).toEqual({
      awaiting_approval: true,
    });
  });

  test("a result the machine notes by itself becomes the last check, once", () => {
    const { db, worker, d } = approvedMachine();
    const missing: CheckResult = {
      answered: false,
      models: [],
      efforts: [],
      reason: "program_missing",
    };
    const first = noteAgentCheck(db, worker, "claude", d, missing, 10);
    expect([first.changed, first.check.state]).toEqual([true, "done"]);
    expect(noteAgentCheck(db, worker, "claude", d, missing, 11).changed).toBe(false);
    expect(
      thrown(() => noteAgentCheck(db, worker, "claude", "0".repeat(64), missing, 12)).kind,
    ).toBe("stale");
    expect(
      thrown(() => noteAgentCheck(db, worker, "claude", d, { ...missing, reason: undefined }, 12))
        .detail,
    ).toEqual({
      kind: "invalid",
      message: "A check that answered has no reason; one that did not has one.",
    });
  });
});
