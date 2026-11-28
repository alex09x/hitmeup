/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Addresses, mentions, canonical JSON, origins, Git authors and previews, as
// the Rust tests check them (tests/proto.rs and the module tests).

import { describe, expect, test } from "bun:test";
import {
  type Address,
  type ApiError,
  canonicalJson,
  gitAuthorError,
  oneLine,
  PREVIEW_CHARS,
  parseAddress,
  parseChat,
  parseMentions,
  parseOrigin,
  preview,
} from "../src/index.ts";

const fails = (f: () => unknown) => {
  try {
    f();
    return false;
  } catch {
    return true;
  }
};
const as = <K extends Address["kind"]>(a: Address, kind: K) => {
  expect(a.kind).toBe(kind);
  return a as Extract<Address, { kind: K }>;
};

describe("addresses", () => {
  test("principals", () => {
    expect(as(parseAddress("@alice"), "principal")).toMatchObject({
      project: null,
      name: "alice",
      session: null,
    });
    const p = as(parseAddress("@shop/alice:s2"), "principal");
    expect([p.project, p.session]).toEqual(["shop", "s2"]);
    expect(as(parseAddress("@alice:s2"), "principal").session).toBe("s2");
    expect(as(parseAddress("@shop/alice"), "principal").session).toBeNull();
    expect(fails(() => parseAddress("@alice:x2"))).toBe(true);
    expect(fails(() => parseAddress("@alice:s"))).toBe(true);
  });

  test("groups", () => {
    const g = (s: string) => as(parseAddress(s), "group");
    expect(g("#ops").name).toBe("ops");
    expect(g("#shop/ops").project).toBe("shop");
    expect(g("#ops:agents").kindFilter).toBe("agents");
    expect(g("#ops:humans").kindFilter).toBe("humans");
    expect(g("#ops[role=developer]").roleFilter).toBe("developer");
    expect(g("#*").name).toBe("all");
    expect(g("#*:agents").kindFilter).toBe("agents");
    expect(g("#*[role=developer]").roleFilter).toBe("developer");
    expect([g("#shop/*").project, g("#shop/*").name]).toEqual(["shop", "all"]);
    expect(g("#shop/*[role=x]").roleFilter).toBe("x");
    expect(fails(() => parseAddress("#ops:bots"))).toBe(true);
    expect(fails(() => parseAddress("#ops[team=x]"))).toBe(true);
  });

  test("roles and dm sets", () => {
    expect(parseAddress("%developer")).toEqual({ kind: "role", name: "developer" });
    expect(as(parseAddress("dm:@builder,@architect,@builder"), "dm").members).toHaveLength(2);
    expect(fails(() => parseAddress("dm:"))).toBe(true);
    const users = (n: number) => Array.from({ length: n }, (_, i) => `@u${i}`).join(",");
    expect(fails(() => parseAddress(`dm:${users(51)}`))).toBe(true);
    expect(fails(() => parseAddress(`dm:${users(50)}`))).toBe(false);
  });

  test("the old @name@org form is refused with the new form as hint", () => {
    let e: unknown;
    try {
      parseAddress("@name@org");
    } catch (x) {
      e = x;
    }
    expect((e as ApiError).code).toBe("address.syntax");
    expect((e as ApiError).hint).toContain("@org/name");
    expect(fails(() => parseAddress("nonsense"))).toBe(true);
    expect(fails(() => parseAddress("@a/b/c"))).toBe(true);
  });

  test("chat specs", () => {
    expect(fails(() => parseChat("#ops"))).toBe(false);
    expect(fails(() => parseChat("dm:@a,@b"))).toBe(false);
    for (const bad of ["#ops:agents", "#ops[role=x]", "@alice", "%dev"])
      expect(fails(() => parseChat(bad))).toBe(true);
  });
});

describe("mentions", () => {
  test("found once each, in order, and not in mail, code or after a word", () => {
    expect(parseMentions("hi @alice and (@shop/bob), %dev! @alice again")).toEqual([
      { kind: "principal", project: null, name: "alice" },
      { kind: "principal", project: "shop", name: "bob" },
      { kind: "role", name: "dev" },
    ]);
    expect(parseMentions("mail a@b.c now")).toEqual([]);
    expect(parseMentions("see `@x` here")).toEqual([]);
    expect(parseMentions("```\n@x %y\n```\n@z")).toHaveLength(1);
    expect(parseMentions("@a: hi")).toHaveLength(1);
    expect(parseMentions("foo@bar")).toEqual([]);
    expect(parseMentions("@alice,@bob")).toHaveLength(2);
    expect(parseMentions("%developer,%reviewer")).toHaveLength(2);
    expect(parseMentions("**@alice** and _%dev_")).toHaveLength(1);
    expect(parseMentions("[@alice] [@shop/bob](x)")).toHaveLength(2);
    expect(parseMentions("ping @Alice!")).toHaveLength(1);
    expect(parseMentions("a.b@c.d x+tag@d.e 50%dev")).toEqual([]);
    expect(parseMentions("**@alice**,%dev")).toEqual([
      { kind: "principal", project: null, name: "alice" },
      { kind: "role", name: "dev" },
    ]);
  });
});

describe("canonical JSON", () => {
  test("key order never matters", () => {
    const v = { list: [3, { y: true, b: null }], inner: { z: 1.5, a: 'q"uote\n' }, A: -7 };
    expect(canonicalJson(v)).toBe(
      '{"A":-7,"inner":{"a":"q\\"uote\\n","z":1.5},"list":[3,{"b":null,"y":true}]}',
    );
    const parsed = JSON.parse(
      '{ "list":[3,{"b":null,"y":true}], "A":-7, "inner": {"z":1.5, "a":"q\\"uote\\n"} }',
    );
    expect(canonicalJson(parsed)).toBe(canonicalJson(v));
  });

  test("keys are ordered by their UTF-8 bytes, as Rust sorts them", () => {
    // U+1F600 is a surrogate pair in UTF-16 (0xD83D...), so a UTF-16 sort puts it
    // before U+FF61; in UTF-8 bytes (F0... after EF...) it comes after, as in Rust.
    const keys = ["\u{1F600}", "\u{ff61}", "z"];
    const order = Object.keys(
      JSON.parse(canonicalJson(Object.fromEntries(keys.map((k) => [k, 1])))),
    );
    expect(order).toEqual(["z", "\u{ff61}", "\u{1F600}"]);
  });
});

describe("origins", () => {
  test("https for any host, http only for loopback, nothing but the origin", () => {
    for (const ok of [
      "http://localhost:8443",
      "http://127.0.0.1:9000/",
      "http://[::1]:8443",
      "https://hmu.lan",
      "https://hmu.example.com:8443/",
      "https://192.168.2.10",
    ]) {
      expect(fails(() => parseOrigin(ok))).toBe(false);
    }
    expect(parseOrigin("https://HMU.lan:443/")).toBe("https://hmu.lan");
    expect(parseOrigin("http://localhost:8443/")).toBe("http://localhost:8443");
    for (const bad of [
      "http://a-lan-host",
      "http://192.168.2.10:8443",
      "ftp://x",
      "https://user:pw@hmu.lan",
      "https://hmu.lan/hmu",
      "https://hmu.lan/?x=1",
      "https://hmu.lan/#f",
      "https://hmu.lan/?",
      "https://hmu.lan/#",
      "hmu.lan",
      "https://",
    ]) {
      expect(fails(() => parseOrigin(bad))).toBe(true);
    }
  });
});

describe("git authors", () => {
  test("the pair is checked before Git receives it", () => {
    expect(gitAuthorError({ name: "María Lee", email: "m+dev@example.org" })).toBeUndefined();
    for (const [name, email] of [
      [" ", "m@example.org"],
      ["Line\nTwo", "m@example.org"],
      ["X", "a@b@c"],
      ["X", "a@"],
      ["X <alias>", "a@b"],
    ]) {
      expect(gitAuthorError({ name: name as string, email: email as string })).toBeDefined();
    }
  });
});

describe("previews", () => {
  test("a long text is cut between words and says there is more", () => {
    expect(preview("fits as it is")).toBe("fits as it is");
    const exact = "x".repeat(PREVIEW_CHARS);
    expect(preview(exact)).toBe(exact);
    const text = `${"слово ".repeat(18)} при старте сессии агента`;
    const p = preview(text);
    expect([...p].length).toBeLessThanOrEqual(PREVIEW_CHARS);
    expect(p.endsWith("…")).toBe(true);
    const words = p.replace(/…$/, "").split(" ");
    expect(words).toEqual(oneLine(text).split(" ").slice(0, words.length));
    expect(preview(`${"слово ".repeat(19).trimEnd()}. Second sentence`).endsWith("слово…")).toBe(
      true,
    );
    expect(preview(`${"a".repeat(PREVIEW_CHARS - 1)} tail`)).toBe(
      `${"a".repeat(PREVIEW_CHARS - 1)}…`,
    );
    expect(preview(`${"w".repeat(90)} ${"b".repeat(28)} tail`).endsWith(`${"b".repeat(28)}…`)).toBe(
      true,
    );
    const one = preview("é".repeat(300));
    expect([...one]).toHaveLength(PREVIEW_CHARS);
    expect(one.endsWith("…")).toBe(true);
  });

  test("control, bidi and zero-width characters become spaces", () => {
    expect(oneLine("a\u{202e}b\u{200b}c\x1b[31md\n\ne")).toBe("a b c [31md e");
  });
});
