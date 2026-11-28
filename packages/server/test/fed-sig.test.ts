/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The federation signature profile and project keys (hitmeup-server
// fed/sig_tests.rs, the tests of fed/keys.rs and fed/mod.rs).

import { expect, test } from "bun:test";
import { join } from "node:path";
import { ulid } from "@hitmeup/proto";
import { createProject } from "@hitmeup/store/src/project/index.ts";
import { publicOf, signWith } from "../src/ed25519.ts";
import { canonicalId, current, OVERLAP_MS, publicKeys, rotate } from "../src/fed/keys.ts";
import { refusal } from "../src/fed/net.ts";
import {
  base,
  contentDigest,
  MAX_WINDOW_S,
  memoryNonces,
  params,
  type SigError,
  SigRefused,
  SKEW_S,
  type Spend,
  sign,
  signAnswer,
  type Verified,
  verify,
  verifyAnswer,
} from "../src/fed/sig.ts";
import { tempDir } from "./support.ts";

const URI = "https://hub.acme.dev/fed/v1/messages";
const NOW = 1_800_000_000;
const seed = (b: number) => new Uint8Array(32).fill(b);
type Signed = Record<string, string>;

/** The SigError of `f`, or "ok" with the key id. */
function outcome(f: () => Verified): SigError | string {
  try {
    return `ok:${f().key_id}`;
  } catch (e) {
    if (e instanceof SigRefused) return e.sig;
    throw e;
  }
}

/** Verify `signed` with a key ring of key 1. */
function check(
  signed: Signed,
  method: string,
  uri: string,
  body: string,
  now: number,
  nonces: Spend,
) {
  return outcome(() =>
    verify(
      method,
      uri,
      body,
      (n) => signed[n] ?? null,
      now,
      nonces,
      (id) => (id === "acme-1" ? publicOf(seed(1)) : null),
    ),
  );
}

/** A validly signed request with hand-chosen `created` / `expires`. */
function handSigned(created: string, expires: string, nonce: string): Signed {
  const p = `("@method" "@target-uri" "content-digest");created=${created};expires=${expires};nonce="${nonce}";keyid="acme-1";alg="ed25519"`;
  const d = contentDigest("");
  const sig = signWith(seed(1), base("POST", URI, d, p));
  return {
    "content-digest": d,
    "signature-input": `hmu=${p}`,
    signature: `hmu=:${Buffer.from(sig).toString("base64")}:`,
  };
}

const kind = (o: SigError | string) => (typeof o === "string" ? o : o.kind);
const req = (body: string, method = "POST") => ({ method, uri: URI, body });

test("extreme times never overflow", () => {
  const n = memoryNonces();
  const MIN = "-9223372036854775808";
  const MAX = "9223372036854775807";
  for (const [c, e] of [
    [MIN, String(NOW + 10)],
    ["-9223372036854775807", MAX],
    [String(NOW), MAX],
    [MAX, MAX],
    ["-1", String(NOW + 10)],
  ] as const) {
    expect([c, e, kind(check(handSigned(c, e, `x${c}${e}`), "POST", URI, "", NOW, n))]).toEqual([
      c,
      e,
      "time",
    ]);
  }
});

test("a failing nonce store is not a replay", () => {
  const s = sign(req("{}"), "acme-1", seed(1), NOW, 60, "s1");
  const broken: Spend = () => {
    throw new Error("disk full");
  };
  const r = check(s, "POST", URI, "{}", NOW, broken);
  expect(r).toEqual({ kind: "storage", why: "disk full" });
  const e = refusal(r as SigError);
  expect([e.code, e.retryable]).toEqual(["server.internal", true]);
  expect(refusal({ kind: "replay" }).code).toBe("auth.invalid");
});

test("a signed answer is bound to its request", () => {
  const v = { key_id: "acme-1", nonce: "n9", digest: contentDigest("req") };
  const s = signAnswer(v, '{"ok":true}', seed(1));
  const vk = publicOf(seed(1));
  const answer = (nonce: string, text: string, key: Uint8Array) => {
    try {
      verifyAnswer(nonce, v.digest, text, s, key);
      return "ok";
    } catch (e) {
      return e instanceof SigRefused ? e.sig.kind : "thrown";
    }
  };
  expect(answer("n9", '{"ok":true}', vk)).toBe("ok");
  expect(answer("n8", '{"ok":true}', vk)).toBe("bad");
  expect(answer("n9", '{"ok":false}', vk)).toBe("bad");
  expect(answer("n9", '{"ok":true}', publicOf(seed(2)))).toBe("bad");
});

test("a signed request verifies once", () => {
  const n = memoryNonces();
  const s = sign(req('{"a":1}', "post"), "acme-1", seed(1), NOW, 60, "n1");
  expect(s["content-digest"]).toBe(contentDigest('{"a":1}'));
  expect(
    s["signature-input"].startsWith('hmu=("@method" "@target-uri" "content-digest");created='),
  ).toBe(true);
  expect(check(s, "POST", URI, '{"a":1}', NOW + 10, n)).toBe("ok:acme-1");
  expect(check(s, "POST", URI, '{"a":1}', NOW + 11, n)).toEqual({ kind: "replay" });
});

test("anything changed is refused", () => {
  const n = memoryNonces();
  const s = sign(req("body"), "acme-1", seed(1), NOW, 60, "n2");
  expect(check(s, "POST", URI, "other", NOW, n)).toEqual({ kind: "digest" });
  expect(check(s, "PUT", URI, "body", NOW, n)).toEqual({ kind: "bad" });
  expect(check(s, "POST", "https://evil.dev/fed/v1/messages", "body", NOW, n)).toEqual({
    kind: "bad",
  });
  // A digest recomputed for a new body doesn't help without the key.
  expect(
    check({ ...s, "content-digest": contentDigest("other") }, "POST", URI, "other", NOW, n),
  ).toEqual({
    kind: "bad",
  });
  // Another key, or an unknown key id.
  const other = sign(req("body"), "acme-1", seed(2), NOW, 60, "n3");
  expect(check(other, "POST", URI, "body", NOW, n)).toEqual({ kind: "bad" });
  const unknown = sign(req("body"), "acme-9", seed(1), NOW, 60, "n4");
  expect(check(unknown, "POST", URI, "body", NOW, n)).toEqual({
    kind: "unknown_key",
    key: "acme-9",
  });
  // None of the failures spent the nonce.
  expect(check(s, "POST", URI, "body", NOW, n)).toBe("ok:acme-1");
});

test("time windows are enforced", () => {
  const n = memoryNonces();
  const s = sign(req(""), "acme-1", seed(1), NOW, 60, "t1");
  expect(kind(check(s, "POST", URI, "", NOW + 60, n))).toBe("time");
  expect(kind(check(s, "POST", URI, "", NOW - SKEW_S - 1, n))).toBe("time");
  // A signer can't ask for a longer window: it is capped at 5 minutes.
  const long = sign(req(""), "acme-1", seed(1), NOW, 3600, "t2");
  expect(long["signature-input"]).toContain(`expires=${NOW + MAX_WINDOW_S}`);
  expect(check(long, "POST", URI, "", NOW + 299, n)).toBe("ok:acme-1");
  // A hand-made long window is refused even with a valid signature.
  expect(
    kind(check(handSigned(String(NOW), String(NOW + 600), "t3"), "POST", URI, "", NOW, n)),
  ).toBe("time");
  expect(params(1, 2, "n", "k")).toBe(
    '("@method" "@target-uri" "content-digest");created=1;expires=2;nonce="n";keyid="k";alg="ed25519"',
  );
});

test("only the fixed shape is accepted", () => {
  const n = memoryNonces();
  const s = sign(req(""), "acme-1", seed(1), NOW, 60, "s1");
  const input = s["signature-input"];
  const withInput = (v: string) => ({ ...s, "signature-input": v });
  expect(
    kind(check(withInput(input.replace(' "content-digest"', "")), "POST", URI, "", NOW, n)),
  ).toBe("shape");
  expect(kind(check(withInput(input.replace("hmu=", "sig1=")), "POST", URI, "", NOW, n))).toBe(
    "shape",
  );
  expect(
    kind(check(withInput(input.replace("ed25519", "hmac-sha256")), "POST", URI, "", NOW, n)),
  ).toBe("shape");
  expect(kind(check(withInput(`${input};tag="x"`), "POST", URI, "", NOW, n))).toBe("shape");
  const { signature: _gone, ...missing } = s;
  expect(check(missing, "POST", URI, "", NOW, n)).toEqual({ kind: "missing", header: "signature" });
  expect(check({ ...s, signature: "hmu=:AAAA:" }, "POST", URI, "", NOW, n)).toEqual({
    kind: "bad",
  });
});

test("a key is made once and rotation overlaps", () => {
  const db = createProject(join(tempDir(), "project.db"), "P1");
  const [id1, sk1] = current(db, 1_000);
  expect(id1.startsWith("P1.")).toBe(true);
  expect(current(db, 2_000)[0]).toBe(id1);
  const id2 = rotate(db, 10_000);
  expect(id2).not.toBe(id1);
  expect(current(db, 10_001)[0]).toBe(id2);
  const ids = (at: number) => publicKeys(db, at).map(([i]) => i);
  expect(ids(10_001)).toEqual([id2, id1]);
  expect(ids(10_000 + OVERLAP_MS)).toEqual([id2]);
  // A request signed with the old key verifies during the overlap only.
  const h = sign({ method: "POST", uri: "https://x/fed", body: "" }, id1, sk1, 20, 60, "n");
  const ring = (at: number) => (id: string) =>
    publicKeys(db, at).find(([i]) => i === id)?.[1] ?? null;
  const run = (at: number) =>
    outcome(() =>
      verify(
        "POST",
        "https://x/fed",
        "",
        (k) => h[k as keyof typeof h] ?? null,
        20,
        memoryNonces(),
        ring(at),
      ),
    );
  expect(run(10_001)).toBe(`ok:${id1}`);
  expect(kind(run(10_000 + OVERLAP_MS))).toBe("unknown_key");
});

test("only canonical ULIDs are ids", () => {
  expect(canonicalId(ulid())).toBe(true);
  for (const bad of [
    "",
    "B1",
    "../../v1/x",
    "01JPEER000000000000000000?",
    "01jpeer0000000000000000000",
    "81JPEER0000000000000000000",
    "01JPEER00000000000000000000",
    "01PEERPROJECT0000000000000",
  ]) {
    expect([bad, canonicalId(bad)]).toEqual([bad, false]);
  }
  expect(canonicalId("01JPEER0000000000000000000")).toBe(true);
});
