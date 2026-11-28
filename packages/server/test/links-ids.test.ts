/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Link ids and keys (hitmeup-server tests/links_egress.rs and
// links_retry.rs, the cases not covered elsewhere): a code's project id must
// be canonical (it becomes a URL path segment) and nothing is called for one
// that is not; a caller must name canonical ids; a redeemer's retry is
// checked against the key it pinned.

import { afterEach, expect, test } from "bun:test";
import { links } from "@hitmeup/store/src/project/links.ts";
import { publicOf } from "../src/ed25519.ts";
import { decode, encode, keysJson } from "../src/fed/link-code.ts";
import { getProjectDb } from "../src/projects.ts";
import { accept, fed, fedTeam, invite, PEER, PEER_LINK } from "./fed-support.ts";
import { expectError } from "./support.ts";
import { ok, type Team, team } from "./team.ts";

const listeners: { stop: () => void }[] = [];
afterEach(() => {
  for (const l of listeners.splice(0)) l.stop();
});

/** A TCP listener on loopback that counts connections and answers nothing. */
function counting(): { port: number; got: () => number } {
  let n = 0;
  const l = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(s) {
        n += 1;
        s.end();
      },
      data() {},
    },
  });
  listeners.push({ stop: () => l.stop(true) });
  return { port: l.port, got: () => n };
}

const seed = (b: number) => new Uint8Array(32).fill(b);
const noLinks = (t: Team) => links(getProjectDb(t.srv.state.projects, t.pid)).length === 0;

test("a code with a path in its project id is not a code", async () => {
  const [a, b] = [await team(), await fedTeam()];
  const good = decode(await invite(a, a.alex));
  if (good === null) throw new Error("a code");
  const target = counting();
  for (const project of ["../../v1/projects/shop/links", "x?y#z", `${PEER}/../x`]) {
    const code = encode({ ...good, url: `http://127.0.0.1:${target.port}`, project });
    await expectError(await accept(b, { code }), 400, "request.invalid");
  }
  await Bun.sleep(100);
  expect(target.got()).toBe(0);
  expect(noLinks(b)).toBe(true);
});

test("a caller must name canonical ids", async () => {
  const a = await team();
  const code = decode(await invite(a, a.alex));
  if (code === null) throw new Error("a code");
  const sk = seed(9);
  const kid = `${PEER}.k1`;
  for (const [pid, link] of [
    ["../x", PEER_LINK],
    [PEER, "B-LINK"],
  ]) {
    const body = {
      token: code.token,
      answer_key: code.key_id,
      from: {
        project_id: pid,
        name: "home",
        url: "https://home.example",
        keys: keysJson([[kid, publicOf(sk)]]),
        share: [],
        allow_dm: false,
        link_id: link,
      },
    };
    await expectError(await fed(a, "links/accept", body, kid, sk), 400, "request.invalid");
  }
  expect(noLinks(a)).toBe(true);
});

test("a retry with another key under the same id is refused", async () => {
  const a = await team();
  const code = decode(await invite(a, a.alex));
  if (code === null) throw new Error("a code");
  const kid = `${PEER}.k1`;
  const body = (sk: Uint8Array) => ({
    token: code.token,
    answer_key: code.key_id,
    from: {
      project_id: PEER,
      name: "home",
      url: "https://home.example",
      keys: keysJson([[kid, publicOf(sk)]]),
      share: [],
      allow_dm: false,
      link_id: PEER_LINK,
    },
  });
  const real = seed(3);
  await ok(fed(a, "links/accept", body(real), kid, real));
  const thief = seed(6);
  await expectError(await fed(a, "links/accept", body(thief), kid, thief), 401, "auth.invalid");
  // The real redeemer still gets its link back.
  await ok(fed(a, "links/accept", body(real), kid, real));
});
