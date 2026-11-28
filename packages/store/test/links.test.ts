/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Links and their invites (hitmeup-store tests/project.rs: the invite and
// alias tests), and the handshake a code starts.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import {
  acceptLinkInvite,
  insertLinkInvite,
  type LinkInvite,
  linkHandshake,
  linkInviteGate,
  redeemedLink,
} from "../src/project/link-invites.ts";
import {
  activeLink,
  activeLinkBy,
  aliasTaken,
  freeAlias,
  insertLink,
  type Link,
  links,
  revokeLink,
} from "../src/project/links.ts";
import { insertPrincipal, type Principal } from "../src/project/principals.ts";
import { tempDir, thrown } from "./support.ts";

const human = (id: string, name: string, role: string): Principal => ({
  id,
  name,
  kind: "human",
  account_id: `acc-${id}`,
  role,
  audit: false,
  about: null,
  created_at: 1,
  paused_at: null,
  removed_at: null,
  roles: [],
});

const link = (id: string, over: Partial<Link> = {}): Link => ({
  id,
  peer_project_id: "P2",
  peer_name: "home",
  peer_url: "https://home",
  peer_keys: "[]",
  share_out: "[]",
  share_in: "[]",
  allow_dm: false,
  state: "active",
  created_by: null,
  created_at: 0,
  revoked_at: null,
  peer_link_id: `peer-${id}`,
  alias: "home",
  ...over,
});

const OPS = '[{"id":"G1","name":"ops"}]';
const pdb = (): ProjectDb => createProject(join(tempDir(), "projects/P1/project.db"), "P1");

describe("links", () => {
  test("a link invite is spent once, and a peer has one active link", () => {
    const db = pdb();
    insertPrincipal(db, human("A", "alex", "owner"));
    insertPrincipal(db, human("M", "mia", "member"));
    const inv = (h: string, expires_at: number, by: string): LinkInvite => ({
      token_hash: h,
      share_out: OPS,
      allow_dm: true,
      created_by: by,
      created_at: 1,
      expires_at,
    });
    insertLinkInvite(db, inv("h1", 100, "A"));
    insertLinkInvite(db, inv("h2", 100, "A"));
    insertLinkInvite(db, inv("old", 10, "A"));
    insertLinkInvite(db, inv("mia", 100, "M"));
    const accept = (h: string, l: Link, signer: string, at: number) =>
      acceptLinkInvite(db, h, l, signer, at);
    expect(thrown(() => accept("old", link("L0"), "P2.k1", 50)).kind).toBe("not_found");
    expect(thrown(() => accept("nope", link("L0"), "P2.k1", 50)).kind).toBe("not_found");
    // An invite of someone who may not link (any more) opens nothing.
    expect(linkInviteGate(db, "mia", 50)).toBeNull();
    expect(thrown(() => accept("mia", link("L0"), "P2.k1", 50)).kind).toBe("not_found");
    expect(linkInviteGate(db, "h1", 50)).toEqual({ open: { issuer: "A" } });
    const l = accept("h1", link("L1"), "P2.k1", 50);
    expect([l.share_out, l.created_at, l.peer_link_id]).toEqual([OPS, 50, "peer-L1"]);
    expect(l.allow_dm).toBe(false);
    expect(linkInviteGate(db, "h1", 51)).toEqual({ redeemed_by: "P2" });
    expect(redeemedLink(db, "h1")?.id).toBe("L1");
    // The same redeemer retrying (a lost answer) gets the same link back.
    expect(accept("h1", link("L2"), "P2.k1", 51).id).toBe("L1");
    // Anyone else, or another key: spent.
    expect(thrown(() => accept("h1", link("L2"), "P2.other", 51)).kind).toBe("not_found");
    expect(
      thrown(() => accept("h1", link("L2", { peer_project_id: "P9" }), "P9.k1", 51)).kind,
    ).toBe("not_found");
    // The same peer again: refused, and the second invite stays unspent.
    expect(thrown(() => accept("h2", link("L3"), "P2.k1", 52)).kind).toBe("already_linked");
    expect(activeLink(db, "P2")?.id).toBe("L1");
    // Revoked (by name), then a new link may be made with the unspent invite.
    expect(revokeLink(db, "home", 60)?.state).toBe("revoked");
    expect(revokeLink(db, "home", 61)).toBeNull();
    const l4 = accept("h2", link("L4", { allow_dm: true }), "P2.k1", 62);
    expect([l4.id, l4.allow_dm]).toEqual(["L4", true]);
    expect(links(db)).toHaveLength(2);
  });

  test("links are named by a unique alias, never by the peer name", () => {
    const db = pdb();
    const shop = (id: string, peer: string, alias: string) =>
      link(id, {
        peer_project_id: peer,
        peer_name: "shop",
        peer_url: "https://x",
        created_at: 1,
        peer_link_id: null,
        alias,
      });
    insertLink(db, shop("L1", "P2", "shop"));
    expect(thrown(() => insertLink(db, shop("L2", "P3", "SHOP"))).kind).toBe("name_taken");
    expect(thrown(() => insertLink(db, shop("L2", "P3", ""))).kind).toBe("invalid");
    expect(freeAlias(db, "shop", [])).toBe("shop-2");
    expect(freeAlias(db, "home", ["Home"])).toBe("home-2");
    insertLink(db, shop("L2", "P3", "shop-2"));
    // A newer peer whose alias looks like another link's id never shadows
    // it: canonical ids resolve first.
    insertLink(db, shop("L3", "P4", "l1"));
    const by = (w: string) => activeLinkBy(db, w)?.id ?? null;
    expect(["L1", "P2", "l1", "SHOP-2", "P3", "nobody"].map(by)).toEqual([
      "L1",
      "L1",
      "L3",
      "L2",
      "L2",
      null,
    ]);
    expect(aliasTaken(db, "Shop-2")).toBe(true);
    // Revoked by alias; the alias is free again.
    expect(revokeLink(db, "shop", 7)?.id).toBe("L1");
    expect(freeAlias(db, "shop", [])).toBe("shop");
    expect(revokeLink(db, "shop", 8)).toBeNull();
  });

  test("a code's handshake keeps its link id, and a retry must ask the same", () => {
    const db = pdb();
    expect(linkHandshake(db, "code", "L1", '{"groups":["G1"]}', 1)).toBe("L1");
    expect(linkHandshake(db, "code", "L2", '{"groups":["G1"]}', 2)).toBe("L1");
    expect(thrown(() => linkHandshake(db, "code", "L3", '{"groups":[]}', 3)).kind).toBe("invalid");
  });
});
