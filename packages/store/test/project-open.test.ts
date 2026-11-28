/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Opening a project.db: its known older layouts (hitmeup-store
// project/upgrade.rs tests), its project id and settings, and what an open
// mends (link aliases, proposal intents, replica groups).

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { open, read } from "../src/conn.ts";
import { isKind } from "../src/error.ts";
import { type Migration, run } from "../src/migrate.ts";
import { putChunk, stats } from "../src/project/blob-bytes.ts";
import {
  bytes,
  closeProject,
  createProject,
  openProject,
  type ProjectDb,
  setSetting,
  setting,
  settingOrInit,
} from "../src/project/index.ts";
import { intent } from "../src/project/proposals.ts";
import { PROJECT } from "../src/schema/index.ts";
import { schemaVersion } from "../src/server/index.ts";
import { tempDir } from "./support.ts";

const sqlOf = (v: number) => PROJECT.find((m) => m[0] === v)?.[1] ?? "";
const V1 = sqlOf(1);
const V3 = sqlOf(3);
const V4 = sqlOf(4);
const latest = String(PROJECT[PROJECT.length - 1]?.[0]);

/** v1 as shipped between 0002062 and 8685ac3. */
function interimV1(): string {
  const from = "  joined_at INTEGER NOT NULL,\n  left_at INTEGER";
  expect(V1).toContain(from);
  return `${V1.replace(
    from,
    "  joined_at INTEGER NOT NULL,\n  joined_seq INTEGER NOT NULL,          -- last event seq at join: from_join history shows seq > this\n  left_at INTEGER",
  )}CREATE TABLE operations (principal TEXT NOT NULL, endpoint TEXT NOT NULL, key TEXT NOT NULL,
                 request_digest BLOB NOT NULL, status INTEGER NOT NULL, response TEXT NOT NULL,
                 expires_at INTEGER NOT NULL, PRIMARY KEY (principal, endpoint, key)) STRICT;`;
}

/** A v1 file built with `schema`, plus `data`. */
function v1File(dir: string, schema: string, data: string): string {
  const path = join(dir, "project.db");
  const c = open(path);
  run(c, path, [[1, schema]]);
  c.run(`INSERT INTO meta(key, value) VALUES('project_id', 'P1');
             INSERT INTO principals(id, name, kind, created_at) VALUES('A', 'alex', 'human', 1);
             INSERT INTO groups(id, name, history, created_by, created_at) VALUES('G', 'sec', 'from_join', 'A', 1);
             ${data}`);
  c.close();
  return path;
}

const joinedSeq = (db: ProjectDb) =>
  read(
    db,
    (c) =>
      c
        .query<{ s: number }, []>("SELECT joined_seq AS s FROM group_members WHERE group_id='G'")
        .get()?.s,
  );

const TWO_EVENTS = `INSERT INTO events(seq, type, object_id, payload, created_at) VALUES
               (1, 'message.created', 'm1', '{}', 100), (2, 'message.created', 'm2', '{}', 300);`;

describe("older layouts", () => {
  test("the original v1 gets a log-end fence, whatever the clocks said", () => {
    const path = v1File(
      tempDir(),
      V1,
      `${TWO_EVENTS} INSERT INTO group_members(group_id, principal_id, role, joined_at) VALUES('G', 'A', 'member', 200);`,
    );
    const db = openProject(path, "P1");
    expect(setting(db, "schema_version")).toBe(latest);
    expect(joinedSeq(db)).toBe(2);
    closeProject(db);
  });

  test("the interim v1 is adopted with its boundaries and records", () => {
    const path = v1File(
      tempDir(),
      interimV1(),
      `${TWO_EVENTS}
             INSERT INTO group_members(group_id, principal_id, role, joined_at, joined_seq)
               VALUES('G', 'A', 'member', 200, 1);
             INSERT INTO operations VALUES('A', 'POST x', 'k1', x'00', 201, '{}', 9999999999999);`,
    );
    const db = openProject(path, "P1");
    expect(setting(db, "schema_version")).toBe(latest);
    expect(joinedSeq(db)).toBe(1);
    expect(
      read(db, (c) => c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM operations").get()?.n),
    ).toBe(1);
    expect(setting(db, "join_boundaries")).toBe("exact");
    closeProject(db);
  });

  test("a half interim layout is refused", () => {
    const path = v1File(tempDir(), V1, "CREATE TABLE operations (x INTEGER) STRICT;");
    let err: unknown;
    try {
      openProject(path);
    } catch (e) {
      err = e;
    }
    expect(isKind(err, "invalid")).toBe(true);
  });

  /** V2 as shipped in 39f412d..dd227e4: a timestamp-estimated boundary. */
  const OLD_V2 = `
        ALTER TABLE group_members ADD COLUMN joined_seq INTEGER NOT NULL DEFAULT 0;
        UPDATE group_members SET joined_seq =
          (SELECT COALESCE(MAX(seq), 0) FROM events WHERE events.created_at <= group_members.joined_at);
        CREATE TABLE operations (principal TEXT NOT NULL, endpoint TEXT NOT NULL, key TEXT NOT NULL,
          request_digest BLOB NOT NULL, status INTEGER NOT NULL, response TEXT NOT NULL,
          expires_at INTEGER NOT NULL, PRIMARY KEY (principal, endpoint, key)) STRICT;`;

  test("files already upgraded by the old v2 are fenced again", () => {
    const ladders: Migration[][] = [
      [
        [1, V1],
        [2, OLD_V2],
      ],
      [
        [1, V1],
        [2, OLD_V2],
        [3, V3],
        [4, V4],
      ],
    ];
    for (const ladder of ladders) {
      const path = v1File(
        tempDir(),
        V1,
        `${TWO_EVENTS} INSERT INTO group_members(group_id, principal_id, role, joined_at) VALUES('G', 'A', 'member', 200);`,
      );
      const c = open(path);
      run(c, path, ladder);
      expect(c.query<{ s: number }, []>("SELECT joined_seq AS s FROM group_members").get()?.s).toBe(
        1,
      );
      c.close();
      const db = openProject(path, "P1");
      expect(setting(db, "schema_version")).toBe(latest);
      expect(joinedSeq(db)).toBe(2);
      expect(setting(db, "join_boundaries")).toBe("fenced-at-v5");
      closeProject(db);
    }
  });
});

describe("project id and settings", () => {
  test("a file of another project is refused; a missing one is not found", () => {
    const d = tempDir();
    const path = join(d, "p", "project.db");
    closeProject(createProject(path, "P1"));
    expect(() => openProject(path, "P2")).toThrow(
      `invalid stored value: ${path} belongs to project P1, not P2`,
    );
    // Creating it again for another project refuses it too.
    expect(() => createProject(path, "P2")).toThrow("belongs to project P1, not P2");
    const again = createProject(path, "P1");
    expect(again.projectId).toBe("P1");
    closeProject(again);
    let err: unknown;
    try {
      openProject(join(d, "none.db"));
    } catch (e) {
      err = e;
    }
    expect(isKind(err, "not_found")).toBe(true);
  });

  test("settings: set, kept on reopen, first init wins, ids refused", () => {
    const path = join(tempDir(), "project.db");
    const db = createProject(path, "P1");
    expect(schemaVersion(db)).toBe(Number(latest));
    setSetting(db, "display_name", "Shop");
    expect(settingOrInit(db, "k", () => "first")).toBe("first");
    expect(settingOrInit(db, "k", () => "second")).toBe("first");
    expect(() => setSetting(db, "project_id", "P2")).toThrow("project_id is not a setting");
    closeProject(db);
    const back = openProject(path);
    expect(setting(back, "display_name")).toBe("Shop");
    expect(setting(back, "none")).toBeNull();
    putChunk(bytes(back), "ab", 1, 0, new Uint8Array([1, 2, 3]));
    expect(stats(bytes(back), "ab", 1)).toEqual([1, 3]);
    closeProject(back);
  });
});

describe("what an open mends", () => {
  test("link aliases, proposal intents and missing replicas", () => {
    const path = join(tempDir(), "project.db");
    closeProject(createProject(path, "P1"));
    const c = open(path);
    const gid = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
    c.run(`INSERT INTO principals(id, name, kind, created_at) VALUES('A', 'alex', 'human', 1);
      INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in, allow_dm,
        state, created_by, created_at, alias)
      VALUES ('L1', 'PEER1', 'Big Shop!', 'https://peer', '[]', '[]',
        '[{"id":"${gid}","name":"Dev Team"}]', 0, 'active', 'A', 5, 'link-l1'),
             ('L2', 'PEER2', 'big shop', 'https://peer2', '[]', '[]', '[]', 0, 'active', 'A', 6, 'Bad Alias');`);
    c.close();
    const db = openProject(path);
    const aliases = read(db, (c) =>
      c.query<{ id: string; alias: string }, []>("SELECT id, alias FROM links ORDER BY id").all(),
    );
    expect(aliases).toEqual([
      { id: "L1", alias: "big-shop" },
      { id: "L2", alias: "big-shop-2" },
    ]);
    const replica = read(db, (c) =>
      c
        .query<{ name: string; role: string }, []>(
          `SELECT g.name AS name, m.role AS role FROM replica_groups r JOIN groups g ON g.id = r.local_group_id
             JOIN group_members m ON m.group_id = g.id WHERE r.link_id='L1'`,
        )
        .all(),
    );
    expect(replica).toEqual([{ name: "big-shop-dev-team", role: "admin" }]);
    closeProject(db);
    // Idempotent: a second open makes nothing more.
    const again = openProject(path);
    expect(
      read(
        again,
        (c) => c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM replica_groups").get()?.n,
      ),
    ).toBe(1);
    closeProject(again);
  });

  test("the intent digest is SHA-256 of kind, priority, parent and body", () => {
    expect(intent("text", "normal", null, "hi")).toBe(
      new Bun.CryptoHasher("sha256").update("text\nnormal\n\nhi").digest("hex"),
    );
  });
});
