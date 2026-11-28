/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agent sign-in strings, binding digests and prefixed tokens, as the Rust
// module tests check them (agent_auth.rs).

import { describe, expect, test } from "bun:test";
import {
  bindingDigest,
  enrollMessage,
  fingerprint,
  makeToken,
  parseToken,
  type SessionOp,
  sessionMessage,
  type TokenKind,
} from "../src/index.ts";

const proof = (op: SessionOp, expiresAt = "T") => ({
  serverId: "S",
  projectId: "P",
  agentId: "A",
  deviceId: "D",
  nonce: "N",
  expiresAt,
  bindingDigest: "",
  op,
});

describe("agent sign-in", () => {
  test("signed strings are domain-separated lines", () => {
    const e = enrollMessage("S", "P", "A", "N", "K");
    expect(e).toBe("hmu/agent-enroll/v1\nS\nP\nA\nN\nK");
    const open: SessionOp = { op: "open" };
    const s = sessionMessage(proof(open, "2026-01-01T00:00:00Z"));
    expect(s).toBe("hmu/agent-session/v2\nS\nP\nA\nD\nN\n2026-01-01T00:00:00Z\n\nopen\n");
    expect(e.split("\n")[0]).not.toBe(s.split("\n")[0]);
    const narrow: SessionOp = { op: "open", scope: ["read:#ops"] };
    const renew: SessionOp = { op: "renew", sessionId: "S1", generation: 3 };
    const m = (op: SessionOp) => sessionMessage(proof(op));
    expect(m(open)).not.toBe(m(narrow));
    expect(m(open)).not.toBe(m(renew));
    expect(m(renew).endsWith("\nrenew\nS1:3")).toBe(true);
  });

  test("the binding digest is canonical", () => {
    expect(bindingDigest()).toBe("");
    expect(bindingDigest(null)).toBe("");
    const a = bindingDigest({ harness: "claude", session: "x" });
    expect(a).toBe(bindingDigest(JSON.parse('{ "session" : "x", "harness":"claude" }')));
    expect(a).toHaveLength(64);
  });

  test("tokens round-trip and garbage is refused", () => {
    const p = "01JD7K3N8P5Q2R9S4T6V8W0X1Y";
    for (const kind of ["session", "service", "challenge", "invite", "a2a"] as TokenKind[]) {
      expect(parseToken(makeToken(kind, p, "sEcr_et"))).toEqual({ kind, projectId: p });
    }
    for (const bad of [
      "",
      "abc",
      `hmu_q_${p}_s`,
      "hmu_a_shop_s",
      `hmu_a_${p}_`,
      `hmu_constructor_${p}_s`,
      `hmu_toString_${p}_s`,
    ]) {
      expect(parseToken(bad)).toBeUndefined();
    }
    expect(fingerprint(new Uint8Array([1, 2, 3])).startsWith("SHA256:")).toBe(true);
    expect(fingerprint(new Uint8Array([1, 2, 3]))).toHaveLength(7 + 32);
  });
});
