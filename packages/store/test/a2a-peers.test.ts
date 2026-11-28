/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A peers in the store (hitmeup-store tests/a2a_peers.rs): only an owner
// or admin issues one; only the agent's owner exposes the agent; and a call
// is live only while EVERY condition holds: the credential (not revoked, not
// expired), its issuer (still an owner or admin), the peer, the exposure by
// the agent's current owner, and the agent (not removed or paused).

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  a2aCaller,
  a2aPeers,
  createA2aPeer,
  exposeToA2a,
  revokeA2aPeer,
  unexposeFromA2a,
} from "../src/project/a2a.ts";
import { createAgent } from "../src/project/agents.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { ME, person } from "./replica-support.ts";
import { tempDir, thrown } from "./support.ts";

const human = (id: string, role: string) => ({ ...person(id), role });
const TOKEN = new Uint8Array(32).fill(7);

function setup(): { db: ProjectDb; sql: (q: string) => void } {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, ME);
  insertPrincipal(db, human("ALEX", "owner"));
  insertPrincipal(db, human("BOB", "member"));
  createAgent(
    db,
    { ...human("AG", "member"), kind: "agent", account_id: null },
    "acc-BOB",
    "BOB",
    2,
  );
  const sql = (q: string) => {
    const c = new Database(path);
    c.run(q);
    c.close();
  };
  return { db, sql };
}

describe("A2A peers", () => {
  test("only an owner or admin issues, and only the agent's owner exposes", () => {
    const { db } = setup();
    expect(thrown(() => createA2aPeer(db, "acme", "BOB", TOKEN, null, 10)).kind).toBe("forbidden");
    const peer = createA2aPeer(db, "acme", "ALEX", TOKEN, null, 10);
    expect(
      thrown(() => createA2aPeer(db, "ACME", "ALEX", new Uint8Array(32).fill(8), null, 11)).kind,
    ).toBe("name_taken");
    expect(thrown(() => exposeToA2a(db, "AG", peer, "ALEX", 12)).kind).toBe("forbidden");
    exposeToA2a(db, "AG", peer, "BOB", 12);
    const peers = a2aPeers(db);
    expect([peers[0]?.label, peers[0]?.agents]).toEqual(["acme", ["AG"]]);
  });

  test("a call is live only while every condition holds", () => {
    const { db, sql } = setup();
    const peer = createA2aPeer(db, "acme", "ALEX", TOKEN, null, 10);
    exposeToA2a(db, "AG", peer, "BOB", 11);
    const live = (now: number) => a2aCaller(db, TOKEN, "AG", now);
    expect(live(20)).toEqual({
      peer_id: peer,
      issuer_account: "acc-ALEX",
      owner_account: "acc-BOB",
    });
    expect(a2aCaller(db, new Uint8Array(32).fill(9), "AG", 20)).toBeNull();
    expect(a2aCaller(db, TOKEN, "BOB", 20)).toBeNull();
    // Each loss ends it; restored, it is live again.
    const cases = [
      [
        "UPDATE principals SET role='member' WHERE id='ALEX'",
        "UPDATE principals SET role='owner' WHERE id='ALEX'",
      ],
      [
        "UPDATE principals SET paused_at=15 WHERE id='AG'",
        "UPDATE principals SET paused_at=NULL WHERE id='AG'",
      ],
      [
        "UPDATE principals SET removed_at=15 WHERE id='BOB'",
        "UPDATE principals SET removed_at=NULL WHERE id='BOB'",
      ],
      [
        "UPDATE ownership SET until=15 WHERE agent_id='AG'",
        "UPDATE ownership SET until=NULL WHERE agent_id='AG'",
      ],
      ["UPDATE a2a_credentials SET revoked_at=15", "UPDATE a2a_credentials SET revoked_at=NULL"],
      ["UPDATE a2a_credentials SET expires_at=20", "UPDATE a2a_credentials SET expires_at=NULL"],
    ] as const;
    for (const [lose, restore] of cases) {
      sql(lose);
      expect(live(20)).toBeNull();
      sql(restore);
      expect(live(20)).not.toBeNull();
    }
    expect(unexposeFromA2a(db, "AG", peer, "BOB", 21)).toBe(true);
    expect(live(22)).toBeNull();
    exposeToA2a(db, "AG", peer, "BOB", 23);
    expect(live(24)).not.toBeNull();
    expect(revokeA2aPeer(db, peer, "ALEX", 25)).toBe(true);
    expect(live(26)).toBeNull();
    expect(thrown(() => exposeToA2a(db, "AG", peer, "BOB", 27)).kind).toBe("not_found");
    const peers = a2aPeers(db);
    expect([peers[0]?.revoked_at, peers[0]?.agents.length]).toEqual([25, 0]);
  });

  test("only the agent's owner or an admin ends an exposure, checked when it commits", () => {
    const { db, sql } = setup();
    insertPrincipal(db, human("CAROL", "admin"));
    const peer = createA2aPeer(db, "acme", "ALEX", TOKEN, null, 10);
    exposeToA2a(db, "AG", peer, "BOB", 11);
    const exposed = () => a2aPeers(db)[0]?.agents.length === 1;
    // A member who doesn't own the agent: refused, the exposure kept.
    insertPrincipal(db, human("DAVE", "member"));
    expect(thrown(() => unexposeFromA2a(db, "AG", peer, "DAVE", 12)).kind).toBe("forbidden");
    expect(exposed()).toBe(true);
    // An admin demoted before the write commits: refused.
    sql("UPDATE principals SET role='member' WHERE id='CAROL'");
    expect(thrown(() => unexposeFromA2a(db, "AG", peer, "CAROL", 13)).kind).toBe("forbidden");
    expect(exposed()).toBe(true);
    // The agent's former owner: refused once the agent changed hands.
    sql("UPDATE ownership SET until=14 WHERE agent_id='AG' AND until IS NULL");
    expect(thrown(() => unexposeFromA2a(db, "AG", peer, "BOB", 15)).kind).toBe("forbidden");
    expect(exposed()).toBe(true);
    // An active admin: allowed.
    expect(unexposeFromA2a(db, "AG", peer, "ALEX", 16)).toBe(true);
    expect(exposed()).toBe(false);
  });
});
