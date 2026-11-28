/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// project.db agents (hitmeup-store tests/agents.rs): creation, enrollment
// codes and nonces, devices, sessions and their renewal, revocation, pause
// and service tokens. The racing renewal is two renewals in turn on one
// writer (no threads in Bun).

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  type AgentSession,
  agentChallenge,
  agentSession,
  challengeDevice,
  endSession,
  issueServiceToken,
  openSession,
  renewSession,
  serviceByToken,
  sessionByToken,
} from "../src/project/agent-sessions.ts";
import {
  agentOwner,
  agentsOf,
  createAgent,
  setAgentPaused,
  skills,
  updateAgent,
  wakeFrom,
} from "../src/project/agents.ts";
import {
  type AgentDevice,
  agentDevice,
  agentDevices,
  enroll,
  enrollChallenge,
  issueEnrollmentCode,
  revokeAgentDevice,
} from "../src/project/enroll.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertPrincipal, type Principal, principal } from "../src/project/principals.ts";
import { tempDir, thrown } from "./support.ts";

/** A distinct 32-byte hash per text. */
const h = (s: string) => new Uint8Array(createHash("sha256").update(s).digest());

const person = (id: string, name: string, kind: string, account: string | null): Principal => ({
  id,
  name,
  kind,
  account_id: account,
  role: "member",
  audit: false,
  about: null,
  created_at: 1,
  paused_at: null,
  removed_at: null,
  roles: [],
});

/** shop: alex (account ACC-A) owns agent B ("builder") and service C ("ci"). */
function shop(): ProjectDb {
  const db = createProject(join(tempDir(), "project.db"), "P1");
  insertPrincipal(db, person("A", "alex", "human", "ACC-A"));
  createAgent(db, person("B", "builder", "agent", null), "ACC-A", "A", 10);
  createAgent(db, person("C", "ci", "service", null), "ACC-A", "A", 10);
  return db;
}

const device = (id: string): AgentDevice => ({
  id,
  agent_id: "B",
  epoch: 0,
  name: "laptop",
  public_key: new Uint8Array(32).fill(7),
  fingerprint: "SHA256:x",
  store: "file",
  created_at: 0,
  last_seen_at: null,
  revoked_at: null,
});

/** Enroll device `id` of B with a fresh code. */
function enrolled(db: ProjectDb, id: string): AgentDevice {
  const [code, nonce] = [h(`code-${id}`), h(`nonce-${id}`)];
  issueEnrollmentCode(db, "B", code, "A", 1_000, 20);
  enrollChallenge(db, "B", code, nonce, 100, 20);
  return enroll(db, code, nonce, device(id), 30);
}

const BINDING = '{"harness":"claude"}';
const session = (id: string, dev: string): AgentSession => ({
  id,
  agent_id: "B",
  device_id: dev,
  label: "s1",
  binding: BINDING,
  scope: null,
  generation: 0,
  started_at: 0,
  token_expires_at: 10_000,
  last_seen_at: null,
  ended_at: null,
  alias: "",
});

describe("agents", () => {
  test("they are created with an owner and unique names", () => {
    const db = shop();
    expect(agentOwner(db, "B")).toEqual({ owner_account_id: "ACC-A", epoch: 1 });
    expect(agentOwner(db, "A")).toBeNull();
    expect(
      thrown(() => createAgent(db, person("X", "Builder", "agent", null), "ACC-A", "A", 11)).kind,
    ).toBe("name_taken");
    expect(
      thrown(() => createAgent(db, person("Y", "yuri", "human", null), "ACC-A", "A", 11)).kind,
    ).toBe("invalid");
    expect(agentsOf(db, "ACC-A")).toEqual(["B", "C"]);
    updateAgent(
      db,
      "B",
      { about: "Builds CI", skills: ["rust", "go"], wake_from: ["owner"] },
      "A",
      12,
    );
    expect(principal(db, "B")?.about).toBe("Builds CI");
    expect(skills(db, "B")).toEqual(["go", "rust"]);
    expect(wakeFrom(db, "B")).toEqual(["owner"]);
  });

  test("a code is single use, expires, and locks after five attempts", () => {
    const db = shop();
    const code = h("code");
    issueEnrollmentCode(db, "B", code, "A", 1_000, 20);
    expect(thrown(() => enrollChallenge(db, "C", code, h("n0"), 100, 20)).kind).toBe(
      "enroll_rejected",
    );
    for (let i = 0; i < 4; i++) {
      expect(thrown(() => enrollChallenge(db, "B", h(`wrong${i}`), h(`w${i}`), 100, 20)).kind).toBe(
        "enroll_rejected",
      );
    }
    enrollChallenge(db, "B", code, h("n1"), 100, 20);
    expect(thrown(() => enrollChallenge(db, "B", code, h("n2"), 100, 20)).kind).toBe(
      "enroll_rejected",
    );
    // The nonce from the fifth attempt still finishes the enrollment once.
    enroll(db, code, h("n1"), device("D1"), 30);
    expect(thrown(() => enroll(db, code, h("n1"), device("D2"), 31)).kind).toBe("enroll_rejected");
    // Expiry: a code past its time and a nonce past its time.
    const late = h("late");
    issueEnrollmentCode(db, "B", late, "A", 50, 20);
    expect(thrown(() => enrollChallenge(db, "B", late, h("n3"), 100, 60)).kind).toBe(
      "enroll_rejected",
    );
    const soon = h("soon");
    issueEnrollmentCode(db, "B", soon, "A", 1_000, 20);
    enrollChallenge(db, "B", soon, h("n4"), 40, 20);
    expect(thrown(() => enroll(db, soon, h("n4"), device("D3"), 41)).kind).toBe("enroll_rejected");
    // A nonce of one code doesn't finish another.
    enrollChallenge(db, "B", soon, h("n5"), 100, 42);
    const other = h("other");
    issueEnrollmentCode(db, "B", other, "A", 1_000, 42);
    expect(thrown(() => enroll(db, other, h("n5"), device("D4"), 43)).kind).toBe("enroll_rejected");
  });

  test("enrollment binds the device to the current epoch", () => {
    const db = shop();
    const d = enrolled(db, "D1");
    expect([d.epoch, d.created_at, d.agent_id]).toEqual([1, 30, "B"]);
    expect(agentDevices(db, "B")).toHaveLength(1);
    expect(agentDevice(db, "D1")?.public_key).toEqual(new Uint8Array(32).fill(7));
  });
});

describe("sessions", () => {
  test("they open, renew and end with their device", () => {
    const db = shop();
    enrolled(db, "D1");
    enrolled(db, "D2");
    agentChallenge(db, "B", "D1", h("c1"), 100);
    expect(challengeDevice(db, h("c1"), 40)).toEqual({ device_id: "D1", expires_at: 100 });
    expect(thrown(() => openSession(db, h("c1"), session("S0", "D2"), h("t0"), 40)).kind).toBe(
      "challenge_rejected",
    );
    expect(openSession(db, h("c1"), session("S1", "D1"), h("t1"), 40).generation).toBe(1);
    expect(thrown(() => openSession(db, h("c1"), session("S2", "D1"), h("t2"), 41)).kind).toBe(
      "challenge_rejected",
    );
    expect(sessionByToken(db, h("t1"), 50)?.id).toBe("S1");
    expect(sessionByToken(db, h("t1"), 10_000)).toBeNull();
    // Renewal: a fresh challenge, the same binding, a new token.
    agentChallenge(db, "B", "D1", h("c2"), 200);
    expect(thrown(() => renewSession(db, h("t1"), h("c2"), "{}", h("t1b"), 20_000, 60)).kind).toBe(
      "challenge_rejected",
    );
    expect(renewSession(db, h("t1"), h("c2"), BINDING, h("t1b"), 20_000, 60).generation).toBe(2);
    expect(sessionByToken(db, h("t1"), 61)).toBeNull();
    expect(sessionByToken(db, h("t1b"), 61)).not.toBeNull();
    // Revoking D1 ends its session; D2 still signs in.
    revokeAgentDevice(db, "B", "D1", "A", 70);
    expect(sessionByToken(db, h("t1b"), 71)).toBeNull();
    expect(agentSession(db, "S1")?.ended_at).not.toBeNull();
    expect(thrown(() => agentChallenge(db, "B", "D1", h("c3"), 300)).kind).toBe("device_revoked");
    agentChallenge(db, "B", "D2", h("c4"), 300);
    expect(thrown(() => revokeAgentDevice(db, "B", "D1", "A", 72)).kind).toBe("not_found");
  });

  test("a pause ends sessions and blocks sign-in until resumed", () => {
    const db = shop();
    enrolled(db, "D1");
    agentChallenge(db, "B", "D1", h("c1"), 100);
    openSession(db, h("c1"), session("S1", "D1"), h("t1"), 40);
    setAgentPaused(db, "B", true, "A", 50);
    expect(sessionByToken(db, h("t1"), 51)).toBeNull();
    expect(thrown(() => agentChallenge(db, "B", "D1", h("c2"), 100)).kind).toBe(
      "agent_unavailable",
    );
    setAgentPaused(db, "B", false, "A", 60);
    agentChallenge(db, "B", "D1", h("c2"), 100);
    expect(sessionByToken(db, h("t1"), 61)).toBeNull();
    endSession(db, "S1", 62);
  });

  test("service tokens are for services and rotate", () => {
    const db = shop();
    expect(
      thrown(() => issueServiceToken(db, "B", h("x"), '["post:#ci"]', false, "A", 10)).kind,
    ).toBe("invalid");
    issueServiceToken(db, "C", h("s1"), '["post:#ci"]', false, "A", 10);
    issueServiceToken(db, "C", h("s2"), '["post:#ci"]', false, "A", 11);
    expect(serviceByToken(db, h("s1"))).not.toBeNull();
    issueServiceToken(db, "C", h("s3"), '["post:#ops"]', true, "A", 12);
    expect(serviceByToken(db, h("s1"))).toBeNull();
    expect(serviceByToken(db, h("s2"))).toBeNull();
    expect(serviceByToken(db, h("s3"))).toEqual({ agent_id: "C", scope: '["post:#ops"]' });
    setAgentPaused(db, "C", true, "A", 13);
    expect(serviceByToken(db, h("s3"))).toBeNull();
  });

  test("sessions get server aliases that renewal keeps", () => {
    const db = shop();
    enrolled(db, "D1");
    const aliases = ["c1", "c2"].map((c, i) => {
      agentChallenge(db, "B", "D1", h(c), 100);
      return openSession(db, h(c), session(`S${i}`, "D1"), h(`t${i}`), 40).alias;
    });
    expect(aliases).toEqual(["s1", "s2"]);
    agentChallenge(db, "B", "D1", h("c3"), 100);
    expect(renewSession(db, h("t0"), h("c3"), BINDING, h("t0b"), 9_000, 50).alias).toBe("s1");
  });

  test("a renewal needs the current unexpired token, and only one wins", () => {
    const db = shop();
    enrolled(db, "D1");
    agentChallenge(db, "B", "D1", h("c1"), 100);
    openSession(db, h("c1"), session("S1", "D1"), h("t1"), 40);
    agentChallenge(db, "B", "D1", h("ra"), 100);
    agentChallenge(db, "B", "D1", h("rb"), 100);
    renewSession(db, h("t1"), h("ra"), BINDING, h("ta"), 9_000, 50);
    expect(thrown(() => renewSession(db, h("t1"), h("rb"), BINDING, h("tb"), 9_000, 50)).kind).toBe(
      "agent_unavailable",
    );
    // An expired token can't renew, even with a valid challenge.
    agentChallenge(db, "B", "D1", h("rc"), 20_000);
    expect(
      thrown(() => renewSession(db, h("ta"), h("rc"), BINDING, h("tc"), 30_000, 9_001)).kind,
    ).toBe("agent_unavailable");
  });
});
