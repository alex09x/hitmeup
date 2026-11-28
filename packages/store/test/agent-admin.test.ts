/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agent admin (project/agent_admin.rs) and runtime reports
// (project/agent_runtime.rs). The Rust store has no test file of its own for
// these (the server's route tests cover them); these check the same rules
// at the store.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { OpRecord } from "../src/ops.ts";
import { createAgentOnce, editAgent } from "../src/project/agent-admin.ts";
import { runtimes, setRuntime } from "../src/project/agent-runtime.ts";
import { agentChallenge, endSession, openSession } from "../src/project/agent-sessions.ts";
import { agentOwner, capabilities, skills, wakeFrom } from "../src/project/agents.ts";
import { enroll, enrollChallenge, issueEnrollmentCode } from "../src/project/enroll.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertPrincipal, type Principal, principal } from "../src/project/principals.ts";
import { tempDir, thrown } from "./support.ts";

const h = (s: string) => new Uint8Array(createHash("sha256").update(s).digest());

const person = (
  id: string,
  kind: string,
  account: string | null,
  role: string,
  roles: string[] = [],
): Principal => ({
  id,
  name: id.toLowerCase(),
  kind,
  account_id: account,
  role,
  audit: false,
  about: null,
  created_at: 1,
  paused_at: null,
  removed_at: null,
  roles,
});

const op = (key: string): OpRecord => ({
  principal: "M",
  endpoint: "POST /v1/agents",
  key,
  digest: new Uint8Array(32),
  status: 201,
  response: "",
  expires_at: 1_000_000,
});

/** An owner (O, account ACC-O) and a member (M, account ACC-M). */
function team(): ProjectDb {
  const db = createProject(join(tempDir(), "project.db"), "P1");
  insertPrincipal(db, person("O", "human", "ACC-O", "owner"));
  insertPrincipal(db, person("M", "human", "ACC-M", "member"));
  return db;
}

const create = (
  db: ProjectDb,
  id: string,
  by: string,
  roles: string[] = [],
  key: string | null = null,
) =>
  createAgentOnce(
    db,
    person(id, "agent", null, "member", roles),
    ["rust"],
    by,
    10,
    key === null ? null : op(key),
    () => JSON.stringify({ id }),
  );

describe("agent admin", () => {
  test("an agent is owned by its creator's account; roles need an admin", () => {
    const db = team();
    create(db, "B", "M");
    expect(agentOwner(db, "B")).toEqual({ owner_account_id: "ACC-M", epoch: 1 });
    expect(skills(db, "B")).toEqual(["rust"]);
    expect(capabilities(db, "B")).toEqual(["dm", "post"]);
    expect(thrown(() => create(db, "C", "M", ["reviewer"])).kind).toBe("forbidden");
    expect(principal(db, "C")).toBeNull();
    create(db, "C", "O", ["reviewer"]);
    expect(principal(db, "C")?.roles).toEqual(["reviewer"]);
    expect(thrown(() => create(db, "B", "O")).kind).toBe("name_taken");
    expect(thrown(() => create(db, "X", "NOBODY")).kind).toBe("forbidden");
  });

  test("a replay of the same key changes nothing", () => {
    const db = team();
    expect(create(db, "B", "M", [], "k1")).toEqual({ done: null });
    const again = create(db, "B2", "M", [], "k1");
    expect("replayed" in again && again.replayed.response).toBe('{"id":"B"}');
    expect(principal(db, "B2")).toBeNull();
  });

  test("the profile needs the owner, roles and capabilities an admin, and a mixed edit is all or nothing", () => {
    const db = team();
    create(db, "B", "M");
    editAgent(db, "M", "B", { about: "builds", wake_from: ["owner"] }, null, null, 20);
    expect([principal(db, "B")?.about, wakeFrom(db, "B")]).toEqual(["builds", ["owner"]]);
    expect(thrown(() => editAgent(db, "O", "B", { about: "x" }, null, null, 21)).kind).toBe(
      "forbidden",
    );
    expect(thrown(() => editAgent(db, "M", "B", {}, null, ["post"], 21)).kind).toBe("forbidden");
    // The member's profile change and the admin-only roles: nothing applies.
    expect(thrown(() => editAgent(db, "M", "B", { about: "y" }, ["reviewer"], null, 22)).kind).toBe(
      "forbidden",
    );
    expect(principal(db, "B")?.about).toBe("builds");
    editAgent(db, "O", "B", {}, ["reviewer"], ["post", "urgent"], 23);
    expect([principal(db, "B")?.roles, capabilities(db, "B")]).toEqual([
      ["reviewer"],
      ["post", "urgent"],
    ]);
    expect(thrown(() => editAgent(db, "O", "B", {}, null, ["fly"], 24)).kind).toBe("invalid");
    expect(thrown(() => editAgent(db, "O", "NOPE", {}, [], null, 24)).kind).toBe("not_found");
  });
});

describe("agent runtime", () => {
  /** Agent B of M with a live session S1 (its token valid until 10 000). */
  function running(): ProjectDb {
    const db = team();
    create(db, "B", "M");
    issueEnrollmentCode(db, "B", h("code"), "M", 1_000, 20);
    enrollChallenge(db, "B", h("code"), h("nonce"), 100, 20);
    enroll(
      db,
      h("code"),
      h("nonce"),
      {
        id: "D1",
        agent_id: "B",
        epoch: 0,
        name: "box",
        public_key: new Uint8Array(32),
        fingerprint: "SHA256:x",
        store: "file",
        created_at: 0,
        last_seen_at: null,
        revoked_at: null,
      },
      30,
    );
    for (const s of ["S1", "S2"]) {
      agentChallenge(db, "B", "D1", h(`c-${s}`), 100);
      openSession(
        db,
        h(`c-${s}`),
        {
          id: s,
          agent_id: "B",
          device_id: "D1",
          label: s,
          binding: "{}",
          scope: null,
          generation: 0,
          started_at: 0,
          token_expires_at: 10_000,
          last_seen_at: null,
          ended_at: null,
          alias: "",
        },
        h(`t-${s}`),
        40,
      );
    }
    return db;
  }

  test("each session keeps its own newest report while it may act", () => {
    const db = running();
    expect(setRuntime(db, "B", "S1", '{"seq":2,"state":"running"}', 50)).toBe(true);
    expect(setRuntime(db, "B", "S1", '{"seq":1,"state":"idle"}', 60)).toBe(false);
    expect(setRuntime(db, "B", "S2", '{"seq":1,"state":"idle"}', 70)).toBe(true);
    expect(runtimes(db, "B", 0, 80).map((r) => [r.session_id, r.report, r.live])).toEqual([
      ["S2", '{"seq":1,"state":"idle"}', true],
      ["S1", '{"seq":2,"state":"running"}', true],
    ]);
    // A stopped report is final.
    setRuntime(db, "B", "S1", '{"seq":3,"state":"stopped"}', 90);
    expect(setRuntime(db, "B", "S1", '{"seq":4,"state":"running"}', 95)).toBe(false);
    // Only the newest, or what was said since `since`.
    expect(runtimes(db, "B", 92, 96).map((r) => r.session_id)).toEqual(["S1"]);
  });

  test("a session that may not act keeps no report", () => {
    const db = running();
    setRuntime(db, "B", "S1", '{"seq":1}', 50);
    endSession(db, "S1", 60);
    expect(setRuntime(db, "B", "S1", '{"seq":2}', 70)).toBe(false);
    expect(runtimes(db, "B", 0, 70)[0]?.live).toBe(false);
    expect(setRuntime(db, "C", "S2", '{"seq":1}', 70)).toBe(false);
  });
});
