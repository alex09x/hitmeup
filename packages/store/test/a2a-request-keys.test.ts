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
import { projectBelow } from "./migrate-support.ts";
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

/** The tables, indexes and triggers of the file at `path`, as created. */
function objects(path: string): unknown[] {
  const c = new Database(path, { readonly: true });
  const all = c
    .query(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name",
    )
    .all();
  c.close();
  return all;
}

/**
 * The rows of the project file at `from`, in a new file made by the real
 * migrations 1 to 46: each table v46 had gets the columns it had then. It
 * replaces a hand rewind of a current file that fell behind the schema:
 * 0f52c0c4 (v106, ci_base) broke it ("table ci_base already exists"), and
 * the drops dee4cc34, 0d99bcea and 3e22df3b added for v106 to v120 needed
 * one more with each new migration.
 */
function asV46(from: string): string {
  return projectBelow(47, (c) => {
    c.run("PRAGMA foreign_keys=OFF");
    c.query("ATTACH ?1 AS cur").run(from);
    const columns = (table: string, schema: string) =>
      c
        .query<{ name: string }, [string, string]>("SELECT name FROM pragma_table_info(?1, ?2)")
        .all(table, schema)
        .map(({ name }) => name);
    const tables = c
      .query<{ name: string }, []>(
        "SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name<>'meta'",
      )
      .all();
    for (const { name } of tables) {
      const now = new Set(columns(name, "cur"));
      const list = columns(name, "main")
        .filter((col) => now.has(col))
        .map((col) => `"${col}"`)
        .join(",");
      if (list !== "")
        c.run(`INSERT INTO main."${name}"(${list}) SELECT ${list} FROM cur."${name}"`);
    }
    c.run("INSERT OR REPLACE INTO main.meta SELECT * FROM cur.meta WHERE key<>'schema_version'");
    c.run("DETACH cur");
    // Nothing handed yet, as before v47.
    c.run("UPDATE deliveries SET handed_at=NULL");
  });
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

  // A real upgrade: a v46 file holding the request, and every migration since
  // runs on open (about 1 s alone, several under a loaded suite), so this one
  // test gets more than bun's 5 s default.
  test("the upgrade keeps older keys and counts older requests handed", () => {
    const f = setup();
    ask(f, ["M1", "AG"], ["k-1", "d1"], 7, 100);
    closeProject(f.db);
    const path = asV46(f.path);
    // As a v46 file had it: the key only on the task's message link, no keys
    // kept, nothing handed.
    expect(objects(path)).toEqual(objects(projectBelow(47)));
    const c = new Database(path, { readonly: true });
    const all = (q: string) => c.query(q).all();
    expect(all("SELECT value FROM meta WHERE key='schema_version'")).toEqual([{ value: "46" }]);
    expect(all("SELECT peer_id FROM a2a_peers")).toEqual([{ peer_id: f.peer }]);
    expect(all("SELECT id, request_message_id FROM a2a_tasks")).toEqual([
      { id: "T-M1", request_message_id: "M1" },
    ]);
    expect(all("SELECT id FROM messages WHERE id='M1'")).toEqual([{ id: "M1" }]);
    expect(all("SELECT task_id, message_id, a2a_message_id FROM a2a_task_messages")).toEqual([
      { task_id: "T-M1", message_id: "M1", a2a_message_id: "k-1" },
    ]);
    expect(all("SELECT handed_at FROM deliveries WHERE message_id='M1'")).toEqual([
      { handed_at: null },
    ]);
    c.close();
    const db = openProject(path, ME);
    const peer = a2aPeers(db)[0]?.peer_id ?? "";
    expect(a2aMessageKey(db, peer, "k-1")).toEqual({ digest: null, task_id: "T-M1" });
    const r = new Database(path, { readonly: true });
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
