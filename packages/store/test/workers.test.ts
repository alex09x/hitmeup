/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Account-owned machines (hitmeup-store server/workers.rs): enrollment,
// one-use proofs, sessions, revocation and the stored report.

import { describe, expect, test } from "bun:test";
import { WorkerReport } from "@hitmeup/proto";
import { read } from "../src/conn.ts";
import { createAccount, disableAccount } from "../src/server/accounts.ts";
import {
  enrollWorker,
  openWorkerSession,
  reportWorker,
  resolveWorkerSession,
  revokeWorker,
  worker,
  workerChallenge,
  workerNonce,
  workersOf,
} from "../src/server/workers.ts";
import { account, h, serverDb, thrown } from "./support.ts";

const key = (n: number) => new Uint8Array(32).fill(n);
const report = () =>
  WorkerReport.parse({
    recipes: [{ role: "build", recipe: "claude-builds", family: "anthropic" }],
    templates: [{ name: "hm", checks: [["bun", "test"]], timeout_s: 3000, digest: "a".repeat(64) }],
    slot: 1,
  });

function enrolled() {
  const db = serverDb();
  createAccount(db, account("A1", "alice"));
  createAccount(db, account("A2", "bob"));
  const w = enrollWorker(db, "A1", "mac", key(1), 10);
  return { db, w };
}

describe("machines", () => {
  test("enrollment is idempotent per owner and key", () => {
    const { db, w } = enrolled();
    expect(enrollWorker(db, "A1", "other", key(1), 11).id).toBe(w.id);
    expect(thrown(() => enrollWorker(db, "A2", "mac", key(1), 11)).kind).toBe("forbidden");
    disableAccount(db, "A2", 12);
    expect(thrown(() => enrollWorker(db, "A2", "x", key(2), 13)).kind).toBe("forbidden");
    expect(workersOf(db, "A1").map((x) => x.name)).toEqual(["mac"]);
    // A revoked key is never revived.
    expect(revokeWorker(db, "A1", w.id, 20)).toBe(true);
    const again = enrollWorker(db, "A1", "mac", key(1), 21);
    expect([again.id, again.revoked_at]).toEqual([w.id, 20]);
    expect(revokeWorker(db, "A2", w.id, 22)).toBe(false);
  });

  test("a proof is used once and opens a session", () => {
    const { db, w } = enrolled();
    workerChallenge(db, w.id, h(1), "n1", 100, 10);
    workerChallenge(db, w.id, h(2), "n2", 100, 10);
    expect(workerNonce(db, w.id, h(1), 50)).toBe("n1");
    expect(workerNonce(db, w.id, h(1), 100)).toBeNull();
    openWorkerSession(db, w.id, h(1), h(9), 500, 50);
    expect(thrown(() => openWorkerSession(db, w.id, h(1), h(8), 500, 51)).kind).toBe(
      "challenge_rejected",
    );
    expect(resolveWorkerSession(db, h(9), 60)).toEqual({ worker_id: w.id, account_id: "A1" });
    expect(worker(db, w.id)?.last_seen_at).toBe(50);
    // Revocation drops every proof and session.
    revokeWorker(db, "A1", w.id, 70);
    expect(resolveWorkerSession(db, h(9), 71)).toBeNull();
    expect(workerNonce(db, w.id, h(2), 71)).toBeNull();
    expect(thrown(() => workerChallenge(db, w.id, h(3), "n3", 200, 72)).kind).toBe(
      "challenge_rejected",
    );
  });

  test("a report is stored as Rust writes it and read back", () => {
    const { db, w } = enrolled();
    workerChallenge(db, w.id, h(1), "n1", 100, 10);
    openWorkerSession(db, w.id, h(1), h(9), 500, 50);
    expect(reportWorker(db, w.id, "A1", h(9), report(), 60)).toBe(true);
    expect(reportWorker(db, w.id, "A2", h(9), report(), 61)).toBe(false);
    expect(reportWorker(db, w.id, "A1", h(8), report(), 61)).toBe(false);
    const stored = read(
      db,
      (c) =>
        c.query<{ report: string }, [string]>("SELECT report FROM workers WHERE id=?1").get(w.id)
          ?.report,
    );
    // Empty labels and lists are left out, as Rust serializes them.
    expect(JSON.parse(stored ?? "{}").recipes[0]).toEqual({
      role: "build",
      recipe: "claude-builds",
      family: "anthropic",
    });
    expect(worker(db, w.id)?.report).toEqual(report());
    const bad = { ...report(), slot: 2 } as unknown as ReturnType<typeof report>;
    expect(thrown(() => reportWorker(db, w.id, "A1", h(9), bad, 62)).kind).toBe("invalid");
  });

  test("a report with a seq is kept only above the stored one: a delayed drain report cannot undo a newer one", () => {
    const { db, w } = enrolled();
    workerChallenge(db, w.id, h(1), "n1", 100, 10);
    openWorkerSession(db, w.id, h(1), h(9), 500, 50);
    const holds = { holds: [{ lane: "group-releases", project: "shop", id: "G1" }] };
    const at = (seq: number | undefined, draining?: typeof holds) =>
      WorkerReport.parse({ ...report(), ...(seq === undefined ? {} : { seq }), draining });
    // The pass report has no seq; the first drain report replaces it.
    expect(reportWorker(db, w.id, "A1", h(9), at(undefined), 60)).toBe(true);
    expect(reportWorker(db, w.id, "A1", h(9), at(1), 61)).toBe(true);
    // The final report (no draining) comes first, the older holds report later.
    expect(reportWorker(db, w.id, "A1", h(9), at(3), 62)).toBe(true);
    expect(reportWorker(db, w.id, "A1", h(9), at(2, holds), 63)).toBe("stale");
    expect(reportWorker(db, w.id, "A1", h(9), at(3, holds), 64)).toBe("stale");
    expect(worker(db, w.id)?.report?.draining).toBeUndefined();
    expect(worker(db, w.id)?.last_seen_at).toBe(62);
    // A stale report of a wrong owner or session is still refused, not hidden as stale.
    expect(reportWorker(db, w.id, "A2", h(9), at(2), 65)).toBe(false);
    expect(reportWorker(db, w.id, "A1", h(8), at(2), 65)).toBe(false);
    // A later one is kept, and a report without a seq always is.
    expect(reportWorker(db, w.id, "A1", h(9), at(4, holds), 66)).toBe(true);
    expect(worker(db, w.id)?.report?.draining).toEqual(holds);
    expect(reportWorker(db, w.id, "A1", h(9), at(undefined), 67)).toBe(true);
  });

  test("a report without a seq keeps the stored fence: a late older request stays stale", () => {
    const { db, w } = enrolled();
    workerChallenge(db, w.id, h(1), "n1", 100, 10);
    openWorkerSession(db, w.id, h(1), h(9), 500, 50);
    const holds = { holds: [{ lane: "group-releases", project: "shop", id: "G1" }] };
    const at = (seq: number | undefined, draining?: typeof holds) =>
      WorkerReport.parse({ ...report(), ...(seq === undefined ? {} : { seq }), draining });
    expect(reportWorker(db, w.id, "A1", h(9), at(3), 60)).toBe(true);
    // A restarted worker sends a normal pass report: it replaces the report, not the fence.
    expect(reportWorker(db, w.id, "A1", h(9), at(undefined), 61)).toBe(true);
    expect(worker(db, w.id)?.report?.seq).toBe(3);
    expect(worker(db, w.id)?.report?.draining).toBeUndefined();
    expect(reportWorker(db, w.id, "A1", h(9), at(2, holds), 62)).toBe("stale");
    expect(worker(db, w.id)?.report?.draining).toBeUndefined();
    expect(reportWorker(db, w.id, "A1", h(9), at(4, holds), 63)).toBe(true);
    expect(worker(db, w.id)?.report?.draining).toEqual(holds);
  });
});
