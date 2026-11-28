/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// from_join admission to a replica (hitmeup-store
// tests/replica_admission.rs): a join waits for the owner's fence and sees
// no history meanwhile; once fenced and caught up to the fence, it sees
// exactly what the owner logged after it, however late the rest was
// imported, and gets deliveries from there on. A fence covers only the joins
// pending when it was asked for.

import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { delivery } from "../src/project/deliveries.ts";
import { group, groupByName, groupMembers, putGroupMember } from "../src/project/groups.ts";
import { closeProject, createProject, openProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import { message } from "../src/project/message-reads.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { replicaOf } from "../src/project/replica.ts";
import {
  admission,
  fenceAdmissions,
  noteOwnerHistory,
  pendingAdmission,
} from "../src/project/replica-admission.ts";
import { applyPage, type Incoming } from "../src/project/replica-apply.ts";
import { replicaSeatList } from "../src/project/replica-seats.ts";
import { PROJECT } from "../src/schema/index.ts";
import { full, G, link, ME, messageOf, OG, OWNER, person } from "./replica-support.ts";
import { tempDir } from "./support.ts";

function setup(history: string): { db: ProjectDb; local: string } {
  const db = createProject(join(tempDir(), "projects/ME/project.db"), ME);
  for (const p of ["ALEX", "BOB", "CAROL"]) insertPrincipal(db, person(p));
  const rule = history === "" ? "" : `,"history":"${history}"`;
  insertLink(db, link(`[{"id":"${OG}","name":"sec"${rule}}]`, "ALEX"));
  return { db, local: groupByName(db, "acme-sec")?.id ?? "" };
}

/** Owner positions `from..=to`, each creating message `M<gseq>`. */
function page(from: number, to: number): Incoming[] {
  const out: Incoming[] = [];
  for (let g = from; g <= to; g++) {
    const id = `M${g}`;
    out.push(
      full(g, "message.created", id, {
        kind: "message.created",
        message: messageOf(id, [OWNER, "S1"], `m${g}`, { created_at: 10 + g }),
        mentions: [],
        files: [],
        targets: [],
      }),
    );
  }
  return out;
}

/** The messages `who` may read in `local` by the from_join boundary. */
function visible(db: ProjectDb, local: string, who: string, upto: number): string[] {
  const joined = groupMembers(db, local).find((m) => m.principal_id === who)?.joined_seq ?? 0;
  const ids = Array.from({ length: upto }, (_, i) => `M${i + 1}`);
  return ids.filter((id) => {
    const m = message(db, id);
    return m !== null && m.seq > joined;
  });
}

const pending = (db: ProjectDb) => pendingAdmission(db, G) ?? 0;

describe("replica admission", () => {
  test("a join sees only what the owner logged after its fence", () => {
    const { db, local } = setup("from_join");
    // The link's maker joined the replica: pending, no history.
    expect(admission(db, local, "ALEX")).toBe("pending");
    applyPage(db, "L1", G, 1, page(1, 3), 20);
    expect(visible(db, local, "ALEX", 3)).toEqual([]);
    expect(delivery(db, "M3", "ALEX")).toBeNull();
    // The owner's head was 2 when alex joined: M3 is after it.
    expect(fenceAdmissions(db, "L1", G, 1, 2, pending(db))).toBe(1);
    expect(admission(db, local, "ALEX")).toBeNull();
    expect(visible(db, local, "ALEX", 3)).toEqual(["M3"]);
    // Bob joins during an outage, before catch-up; the owner's head is 5
    // then. Carol joins after the fence was asked for: not covered.
    putGroupMember(db, local, "BOB", "member", "ALEX", 30);
    const upto = pending(db);
    putGroupMember(db, local, "CAROL", "member", "ALEX", 31);
    fenceAdmissions(db, "L1", G, 1, 5, upto);
    expect([admission(db, local, "BOB"), admission(db, local, "CAROL")]).toEqual([
      "fenced",
      "pending",
    ]);
    expect(visible(db, local, "BOB", 3)).toEqual([]);
    // Catch-up: M4 and M5 were logged before bob's join, M6 after.
    applyPage(db, "L1", G, 1, page(4, 6), 40);
    expect(admission(db, local, "BOB")).toBeNull();
    expect(visible(db, local, "BOB", 6)).toEqual(["M6"]);
    expect(delivery(db, "M5", "BOB")).toBeNull();
    expect(delivery(db, "M6", "BOB")).not.toBeNull();
    expect(visible(db, local, "CAROL", 6)).toEqual([]);
    expect(visible(db, local, "ALEX", 6)).toEqual(["M3", "M4", "M5", "M6"]);
    // A fence of another epoch, or over another link, does nothing.
    const later = pending(db);
    expect(() => fenceAdmissions(db, "L1", G, 2, 6, later)).toThrow();
    expect(() => fenceAdmissions(db, "L9", G, 1, 6, later)).toThrow();
    expect(admission(db, local, "CAROL")).toBe("pending");
  });

  test("a replica of an open group admits at once", () => {
    const { db, local } = setup("all");
    expect(admission(db, local, "ALEX")).toBeNull();
    putGroupMember(db, local, "BOB", "member", "ALEX", 30);
    expect(pendingAdmission(db, G)).toBeNull();
    applyPage(db, "L1", G, 1, page(1, 2), 40);
    expect(visible(db, local, "BOB", 2)).toEqual(["M1", "M2"]);
  });

  test("a fence pins its epoch before any page", () => {
    const { db, local } = setup("from_join");
    // Fenced at epoch 1 before anything was applied.
    fenceAdmissions(db, "L1", G, 1, 2, pending(db));
    expect(replicaOf(db, local)?.epoch).toBe(1);
    // A page of epoch 2 is refused; nothing is admitted by it.
    const p2 = page(1, 3).map((e) => ({ ...e, event_id: `${e.event_id}-2` }));
    expect(() => applyPage(db, "L1", G, 2, p2, 20)).toThrow();
    expect(admission(db, local, "ALEX")).toBe("fenced");
    // Epoch 1 admits at the fence.
    applyPage(db, "L1", G, 1, page(1, 3), 21);
    expect(admission(db, local, "ALEX")).toBeNull();
    expect(visible(db, local, "ALEX", 3)).toEqual(["M3"]);
  });

  test("a member waiting for its fence is not offered to the owner", () => {
    const { db, local } = setup("from_join");
    expect(replicaSeatList(db, local)).toEqual([]);
    const upto = pending(db);
    applyPage(db, "L1", G, 1, page(1, 1), 20);
    fenceAdmissions(db, "L1", G, 1, 1, upto);
    expect(replicaSeatList(db, local).map((s) => s.remote_id)).toEqual(["ALEX"]);
  });

  test("a share without its rule is from_join until the owner says", () => {
    const { db, local } = setup("");
    // No rule given: closed until the owner's pages tell.
    expect(group(db, local)?.history).toBe("from_join");
    expect(admission(db, local, "ALEX")).toBe("pending");
    applyPage(db, "L1", G, 1, page(1, 2), 20);
    expect(visible(db, local, "ALEX", 2)).toEqual([]);
    // The owner's page says all: everyone sees the whole history.
    expect(noteOwnerHistory(db, "L1", G, "all", 30)).toBe(true);
    expect(noteOwnerHistory(db, "L1", G, "all", 30)).toBe(false);
    expect(admission(db, local, "ALEX")).toBeNull();
    expect(visible(db, local, "ALEX", 2)).toEqual(["M1", "M2"]);
    // Back to from_join: everyone waits for a fence again.
    expect(noteOwnerHistory(db, "L1", G, "from_join", 30)).toBe(true);
    expect(admission(db, local, "ALEX")).toBe("pending");
    expect(visible(db, local, "ALEX", 2)).toEqual([]);
    expect(noteOwnerHistory(db, "L9", G, "all", 30)).toBe(false);
  });

  test("an upgraded replica without a known rule closes", () => {
    const path = join(tempDir(), "projects/ME/project.db");
    mkdirSync(dirname(path), { recursive: true });
    // A v34 file: a replica made when shares carried no rule (history 'all'
    // then), its member seeing everything.
    const c = open(path);
    migrate.run(c, path, PROJECT.slice(0, 34));
    c.run(`INSERT INTO meta(key, value) VALUES ('project_id', 'ME');
           INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('ALEX', 'alex', 'human', 'acc', 'owner', 1);
           INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in,
             allow_dm, state, created_by, created_at, peer_link_id, alias)
           VALUES ('L1', '${OWNER}', 'acme', 'https://a', '[]', '[]', '[{"id":"${OG}","name":"sec"}]', 0, 'active', 'ALEX', 5, 'X', 'acme');
           INSERT INTO groups(id, name, history, pins, created_by, created_at) VALUES ('LG', 'acme-sec', 'all', 'members', 'ALEX', 5);
           INSERT INTO replica_groups(owner_project_id, group_id, link_id, local_group_id) VALUES ('${OWNER}', '${OG}', 'L1', 'LG');
           INSERT INTO group_members(group_id, principal_id, role, joined_at, joined_seq) VALUES ('LG', 'ALEX', 'admin', 5, 0);`);
    c.close();
    const db = openProject(path, "ME");
    expect(groupByName(db, "acme-sec")?.history).toBe("from_join");
    expect(admission(db, "LG", "ALEX")).toBe("pending");
    closeProject(db);
  });
});
