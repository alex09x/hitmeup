/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A requests in the store (hitmeup-store tests/a2a_request_keys.rs): the
// very credential of the call is checked inside the send (live by the
// transaction's clock, its issuer still an owner or admin); a messageId is
// the peer's once, whatever the agent, kept as long as its task; and the
// upgrade to v47 keeps the keys of older requests (without a digest) and
// counts their requests as handed.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { a2aPeers, createA2aPeer, exposeToA2a } from "../src/project/a2a.ts";
import { cancelA2aTask } from "../src/project/a2a-task-states.ts";
import { a2aMessageKey } from "../src/project/a2a-tasks.ts";
import { createAgent } from "../src/project/agents.ts";
import {
  closeProject,
  createProject,
  openProject,
  type ProjectDb,
  setClock,
} from "../src/project/index.ts";
import { dmThread, message } from "../src/project/message-reads.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { human, lost, post, sendAs } from "./a2a-support.ts";
import { ME } from "./replica-support.ts";
import { tempDir, thrown } from "./support.ts";

interface Fx {
  db: ProjectDb;
  path: string;
  peer: string;
  sql: (q: string) => void;
  /** Set the database's clock (what a send checks liveness by). */
  at: (now: number) => void;
}

function setup(): Fx {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, ME);
  insertPrincipal(db, human("ALEX", "owner"));
  insertPrincipal(db, human("CAROL", "admin"));
  insertPrincipal(db, human("BOB", "member"));
  for (const ag of ["AG", "AG2"]) {
    createAgent(
      db,
      { ...human(ag, "member"), kind: "agent", account_id: null },
      "acc-BOB",
      "BOB",
      2,
    );
  }
  const sql = (q: string) => {
    const c = new Database(path);
    c.run(q);
    c.close();
  };
  // CAROL issues the credential [7; 32] (one expiring at 500: [9; 32]).
  const peer = createA2aPeer(db, "acme", "CAROL", new Uint8Array(32).fill(7), null, 10);
  sql(`INSERT INTO a2a_credentials(token_hash, peer_id, issuer_id, created_at, expires_at)
       VALUES (x'${"09".repeat(32)}', '${peer}', 'CAROL', 10, 500)`);
  for (const ag of ["AG", "AG2"]) exposeToA2a(db, ag, peer, "BOB", 11);
  let clock = 0;
  setClock(db, () => clock);
  return {
    db,
    path,
    peer,
    sql,
    at: (now) => {
      clock = now;
    },
  };
}

/** A new task `id` to `agent` with key `key` (meaning `digest`), over credential `cred`, made at `made`, committed when the clock says `at`. */
function ask(
  f: Fx,
  [id, agent]: readonly [string, string],
  [key, digest]: readonly [string, string],
  cred: number,
  made: number,
  at = made,
): void {
  f.at(at);
  const dm = dmThread(f.db, [f.peer, agent], made);
  const p = {
    ...post([f.peer, cred], `T-${id}`, true, `C-${id}`, true, key),
    agent_id: agent,
    digest: new TextEncoder().encode(digest),
  };
  sendAs(
    f.db,
    [id, id, dm, f.peer],
    { kind: "a2a", post: p },
    [{ principal_id: agent, attention: "wake", reason: "dm" }],
    {
      created_at: made,
    },
  );
}

describe("A2A request keys", () => {
  test("the call's credential is checked inside the send", () => {
    const f = setup();
    ask(f, ["M1", "AG"], ["k-1", "d1"], 7, 100);
    // Expired by the time the send commits: refused.
    ask(f, ["M2", "AG"], ["k-2", "d2"], 9, 400);
    expect(lost(() => ask(f, ["X1", "AG"], ["k-3", "d3"], 9, 500))).toBe(true);
    // Made while live (400) but committed after the expiry (600): the
    // transaction's clock decides.
    expect(lost(() => ask(f, ["X0", "AG"], ["k-9", "d9"], 9, 400, 600))).toBe(true);
    // Another peer's, or no such credential.
    expect(lost(() => ask(f, ["X2", "AG"], ["k-4", "d4"], 8, 100))).toBe(true);
    // Revoked.
    f.sql(`UPDATE a2a_credentials SET revoked_at=101 WHERE token_hash=x'${"09".repeat(32)}'`);
    expect(lost(() => ask(f, ["X3", "AG"], ["k-5", "d5"], 9, 102))).toBe(true);
    // Its issuer demoted, or removed.
    f.sql("UPDATE principals SET role='member' WHERE id='CAROL'");
    expect(lost(() => ask(f, ["X4", "AG"], ["k-6", "d6"], 7, 103))).toBe(true);
    f.sql("UPDATE principals SET role='admin', removed_at=104 WHERE id='CAROL'");
    expect(lost(() => ask(f, ["X5", "AG"], ["k-7", "d7"], 7, 105))).toBe(true);
    f.sql("UPDATE principals SET removed_at=NULL WHERE id='CAROL'");
    ask(f, ["M3", "AG"], ["k-8", "d8"], 7, 106);
    for (const id of ["X0", "X1", "X2", "X3", "X4", "X5"]) expect(message(f.db, id)).toBeNull();
  });

  test("a messageId is the peer's once, for every agent", () => {
    const f = setup();
    ask(f, ["M1", "AG"], ["k-1", "d1"], 7, 100);
    expect(a2aMessageKey(f.db, f.peer, "k-1")).toEqual({
      digest: new TextEncoder().encode("d1"),
      task_id: "T-M1",
    });
    // The same key for another agent (or the same): refused in the send.
    expect(thrown(() => ask(f, ["X1", "AG2"], ["k-1", "d1"], 7, 101)).kind).toBe(
      "idempotency_key_reused",
    );
    expect(thrown(() => ask(f, ["X2", "AG"], ["k-1", "d9"], 7, 102)).kind).toBe(
      "idempotency_key_reused",
    );
    expect([message(f.db, "X1"), message(f.db, "X2")]).toEqual([null, null]);
    expect(a2aMessageKey(f.db, f.peer, "k-2")).toBeNull();
  });

  // A real upgrade: the file goes back to v46 and every migration since runs
  // again on open (about 1 s alone, several under a loaded suite), so this
  // one test gets more than bun's 5 s default.
  test("the upgrade keeps older keys and counts older requests handed", () => {
    const f = setup();
    ask(f, ["M1", "AG"], ["k-1", "d1"], 7, 100);
    closeProject(f.db);
    // As a v46 file had it: no keys kept, nothing handed (and none of the
    // later versions' tables).
    const c = new Database(f.path);
    const triggers = c
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'work_setup_*'",
      )
      .all();
    for (const { name } of triggers) c.run(`DROP TRIGGER ${name}`);
    c.run(
      "DROP TABLE work_sources; DROP TABLE work_reported_devices; DROP TABLE work_setup_epoch;",
    );
    // Versions 106 to 120. The v119 column goes with request_groups below.
    c.run(`DROP TABLE project_pause; DROP TABLE work_review_followups;
           DROP TABLE work_chain_lines; DROP TABLE work_shape_answers; DROP TABLE work_lead_runs;
           DROP TABLE deploys; DROP TABLE work_plan_reviews;
           DROP TABLE work_branches_cleaned; DROP TABLE work_flaky_tests; DROP TABLE ci_base;`);
    // Versions 70 to 85; referencing tables go first.
    c.run(`DROP TABLE work_ticket_landing; DROP TABLE link_revoke_outbox; DROP TABLE project_rules_revisions; DROP TABLE project_rules; DROP TABLE work_ask_chains; DROP TABLE work_ask_jobs; DROP TABLE work_ask_outbox; DROP TABLE work_ask_messages;
           DROP TABLE work_ask_origins; DROP TABLE work_asks;
           DROP TRIGGER worker_team_seat_independent; DROP TRIGGER worker_team_seat_deleted;
           DROP TRIGGER worker_team_role_deleted;
           DROP TABLE work_shape_run_usage; DROP TABLE work_run_usage;
           DROP TABLE work_shape_run_activity_sources; DROP TABLE work_shape_run_activity;
           DROP TABLE work_run_activity_sources; DROP TABLE work_run_activity;
           DROP TABLE work_run_routes;
           DROP TABLE work_git_authors;
           DROP TABLE worker_team_seats; DROP TABLE worker_team_functional_roles;
           DROP TABLE worker_team_grants; DROP TABLE worker_team_roles;
           DROP TABLE worker_teams; DROP TABLE worker_team_workers;
           DROP TABLE work_comment_runs; DROP TABLE work_comment_returns;
           DROP TABLE work_comment_messages; DROP TABLE work_comment_threads;
           DROP TABLE work_comment_receipts;`);
    c.run(`DROP TABLE a2a_message_keys; UPDATE deliveries SET handed_at=NULL;
           DROP TABLE a2a_imports; DROP TABLE a2a_remote_contexts; DROP TABLE a2a_outbox; DROP TABLE a2a_remotes;
           DROP TABLE dm_members; DROP INDEX group_members_by_principal; DROP TABLE agent_runtime;
           DROP TABLE work_shape_tickets; DROP TABLE work_shape_runs; DROP TABLE work_shapes;
           DROP TABLE work_peer_parts; DROP TABLE work_peer_cancels; DROP TABLE work_peer_receipts; DROP TABLE work_peer_outbox;
           DROP TABLE work_delegations; DROP TABLE work_peer_maps;
           DROP TABLE work_queue; DROP TABLE work_queue_devices;
           DROP TABLE work_runs; DROP TABLE work_runners; DROP TABLE work_profiles;
           DROP TABLE work_repos;
           DROP TABLE work_dispatch; DROP TABLE work_log; DROP TABLE work_blocks;
           DROP TABLE request_group_fixes; DROP TABLE request_group_items; DROP TABLE request_groups;
           DROP TABLE intake_batch_items; DROP TABLE intake_batches;
           DROP TABLE work_tickets; DROP TABLE work_requests;
           DROP TABLE settings;
           UPDATE meta SET value='46' WHERE key='schema_version';`);
    // SQLite made `sqlite_sequence` for v66's AUTOINCREMENT table and
    // refuses to DROP it. Rust deletes its schema row; Bun's SQLite runs in
    // defensive mode (no writable_schema), so its rows go instead: the
    // upgrade makes the table again whatever is there.
    c.run("DELETE FROM sqlite_sequence; VACUUM;");
    c.close();
    const db = openProject(f.path, ME);
    const peer = a2aPeers(db)[0]?.peer_id ?? "";
    expect(a2aMessageKey(db, peer, "k-1")).toEqual({ digest: null, task_id: "T-M1" });
    const r = new Database(f.path, { readonly: true });
    const handed = r
      .query<{ h: number | null }, []>(
        "SELECT handed_at AS h FROM deliveries WHERE message_id='M1'",
      )
      .get();
    r.close();
    expect(handed?.h ?? null).not.toBeNull();
    expect("not_cancelable" in cancelA2aTask(db, peer, "AG", "T-M1", 200)).toBe(true);
    closeProject(db);
  }, 30_000);
});
