/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the screens draw and say (crates/hitmeup-desktop-core/tests/
// present.rs, results.rs, notices.rs, firstrun.rs and appearance.rs): the
// sidebar, a message row, the composer; a request's results; the sign-in
// and connection notices; the first run's rules; the appearance kept.

import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as appearance from "../src/appearance.ts";
import * as kept from "../src/appearance-file.ts";
import { approvalUrl, countdown, deviceName, serverOrigin } from "../src/firstrun.ts";
import * as n from "../src/notices.ts";
import { badge, clock, compose, messageRow, placeholder, sidebarOf, size } from "../src/present.ts";
import { collectionOf, results } from "../src/results.ts";
import { tempDir } from "./script.ts";

test("the sidebar splits groups and direct in the list's order", () => {
  const page = {
    items: [
      {
        kind: "dm",
        id: "D1",
        name: "dm",
        ref: "D1",
        with: [{ id: "B", name: "builder", kind: "agent" }],
        last: { preview: "build 812 green" },
        for_you: 2,
        for_you_more: false,
      },
      {
        kind: "group",
        id: "G1",
        name: "ops",
        ref: "#ops",
        last: { preview: "deploy" },
        for_you: 100,
        for_you_more: true,
      },
      {
        kind: "group",
        id: "P",
        name: "all",
        ref: "#all",
        last: null,
        for_you: 0,
        for_you_more: false,
      },
      {
        kind: "dm",
        id: "D2",
        name: "dm",
        ref: "D2",
        with: [
          { name: "bob", kind: "human" },
          { name: "carol", kind: "human" },
        ],
        last: null,
        for_you: 0,
      },
    ],
  };
  const s = sidebarOf("P", page);
  expect(s.groups.map((r) => r.label)).toEqual(["# ops", "# all"]);
  expect(s.direct.map((r) => r.label)).toEqual(["builder", "bob, carol"]);
  expect(s.direct[0]?.key).toEqual(["P", "dm:D1"]);
  expect(s.direct[0]?.kind).toBe("agent");
  expect([s.groups[0]?.reference, s.groups[0]?.last]).toEqual(["#ops", "deploy"]);
  expect([...s.groups, ...s.direct].map(badge)).toEqual(["100+", undefined, "2", undefined]);
  if (s.groups[0] === undefined || s.direct[1] === undefined) throw new Error("rows");
  expect(placeholder(s.groups[0])).toBe("Message #ops");
  expect(placeholder(s.direct[1])).toBe("Message bob, carol");
  // A direct message not made yet (opened from a profile or a person) is still a DM.
  expect(placeholder({ ...s.direct[1], key: ["P", "new:B"] })).toBe("Message bob, carol");
});

test("a message becomes a transcript row", () => {
  const m = {
    id: "M1",
    from: { name: "builder", kind: "agent" },
    body: "Build 812 is green.",
    created_at: "2026-11-17T09:41:05.120Z",
    deleted: null,
    pinned: true,
    attachments: [
      { name: "build-812.log", size: 2_202_009, expired: false },
      { name: "old.png", size: 512, expired: true },
      { name: "far.zip", size: 10, expired: false, available: false },
    ],
  };
  const r = messageRow(m, 120, true);
  expect([r.initial, r.shape, r.badge]).toEqual(["B", "square", "agent"]);
  // UTC+2.
  expect(r.time).toBe("11:41");
  expect([r.for_you, r.pinned, r.deleted]).toEqual([true, true, false]);
  expect(r.files).toEqual([
    ["build-812.log", "2.1 MB", true],
    ["old.png", "512 B", false],
    ["far.zip", "10 B", false],
  ]);
  const person = {
    id: "M2",
    from: { name: "bob", kind: "human" },
    body: "hi",
    created_at: "2026-11-17T00:10:00Z",
    deleted: null,
  };
  const p = messageRow(person, -60, false);
  expect([p.shape, p.badge, p.time]).toEqual(["round", null, "23:10"]);
  const gone = {
    id: "M3",
    from: { name: "ci", kind: "service" },
    body: null,
    created_at: "2026-11-17T10:00:00Z",
    deleted: { by: "alex", at: "t" },
  };
  const g = messageRow(gone, 0, true);
  expect([g.body, g.deleted, g.for_you, g.badge]).toEqual([
    "Deleted by alex",
    true,
    false,
    "service",
  ]);
  // Past the project's retention: a tombstone that says so, not someone named "retention".
  const kept = messageRow({ ...gone, id: "M4", deleted: { by: "retention", at: "t" } }, 0, true);
  expect(kept.deleted).toBe(true);
  expect(kept.body).toStartWith("Removed by retention");
});

test("sizes, times and what the composer sends", () => {
  expect([size(0), size(1536), size(3 * 1024 * 1024 * 1024)]).toEqual(["0 B", "1.5 KB", "3.0 GB"]);
  expect(clock("2026-11-17T23:30:00Z", 60)).toBe("00:30");
  expect(compose("#ops", "  \n ")).toBeUndefined();
  expect(compose("#ops", "  ship it \n")).toEqual({ chat: "#ops", body: "ship it" });
});

test("a DM has a peer only when proven one-to-one", () => {
  const dm = (id: string, peers: unknown) => ({
    kind: "dm",
    id,
    ref: id,
    peers,
    with: [{ id: "B", name: "bob", kind: "human" }],
  });
  const page = {
    items: [
      dm("D1", ["B"]),
      dm("D2", ["B", "C"]),
      { kind: "dm", id: "D3", ref: "D3", with: [{ id: "B", name: "bob" }] },
    ],
  };
  const sb = sidebarOf("P", page);
  expect(sb.direct.map((r) => r.peer)).toEqual([["B", "bob"], null, null]);
  // Shown as bob, yet not bob's DM.
  expect(sb.direct[1]?.label).toBe("bob");
});

test("a DM is routed by name only through its address", () => {
  // A remote member whose link is revoked must not become a `dm:@carol`
  // route where a post for a local Carol could land.
  const dm = (id: string, w: { id: string }) => ({
    kind: "dm",
    id,
    ref: id,
    peers: [w.id],
    with: [w],
  });
  const page = {
    items: [
      dm("D1", { id: "B", name: "bob", address: "bob", kind: "human" } as never),
      dm("D2", { id: "C", name: "vendor/carol", address: "vendor/carol", kind: "remote" } as never),
      dm("D3", { id: "X", name: "carol (no link)", address: null, kind: "remote" } as never),
      // A server that says no address: a member's name is its address; a remote member has none.
      dm("D4", { id: "E", name: "erin", kind: "agent" } as never),
      dm("D5", { id: "Y", name: "carol", kind: "remote" } as never),
      // Said null, empty or no text for a member: nothing reaches it either.
      dm("D6", { id: "Z", name: "zed", address: null, kind: "human" } as never),
      dm("D8", { id: "W", name: "wim", address: "", kind: "human" } as never),
      dm("D9", { id: "V", name: "vic", address: 7, kind: "human" } as never),
    ],
  };
  const sb = sidebarOf("P", page);
  expect(sb.direct.map((r) => r.address)).toEqual([
    "bob",
    "vendor/carol",
    null,
    "erin",
    null,
    null,
    null,
    null,
  ]);
  // Still that person's DM (by id), and shown by its name.
  expect(sb.direct[2]?.peer).toEqual(["X", "carol (no link)"]);
  // Not proven one-to-one: no address, whatever `with` says.
  const two = {
    items: [
      {
        kind: "dm",
        id: "D7",
        ref: "D7",
        peers: ["B", "C"],
        with: [{ id: "B", name: "bob", address: "bob", kind: "human" }],
      },
    ],
  };
  expect(sidebarOf("P", two).direct[0]?.address).toBeNull();
});

test("a closed collection reads as the card", () => {
  const p1 = {
    closes_at: "2026-11-17T10:44:00Z",
    closed_at: "2026-11-17T10:44:00Z",
    summary: { answered: 3, no_answer: 1, unseen: 1, not_delivered: 1 },
    respondents: [
      {
        principal: { name: "builder" },
        outcome: "answered",
        answer: { id: "a1", body: "yes,\n811 too", at: "2026-11-17T10:31:00Z" },
      },
      { principal: { name: "tuner" }, outcome: "no_answer", answer: null },
      { principal: { name: "spy" }, outcome: "answered", answer: { id: "a9" } },
    ],
    next: "p3",
  };
  const p2 = {
    respondents: [
      { principal: { name: "docs-bot" }, outcome: "unseen", answer: null },
      { principal: { name: "ci" }, outcome: "not_delivered", answer: null },
    ],
    next: null,
  };
  const one = results([p1], 0);
  expect(one?.summary).toBe("3 answered · 1 no answer · 1 unseen · 1 not delivered");
  expect(one?.rows).toEqual([
    'builder — answered 10:31: "yes, 811 too"',
    "tuner — no answer",
    "spy — answered (you can't read the answer)",
  ]);
  expect(one?.next).toBe("p3");
  expect(one?.footer).toStartWith("Closed 10:44; each outcome is the one frozen at close.");
  expect(one?.footer).toEndWith("Showing 3; more on the next page.");
  const both = results([p1, p2], 0);
  expect([both?.rows.length, both?.rows[4], both?.next]).toEqual([5, "ci — not delivered", null]);
  expect(both?.footer).toEndWith("Showing all 5.");
  expect(results([], 0)).toBeUndefined();
});

test("an open collection says it may change, and an answer in it reads answered", () => {
  const open = (respondents: unknown[]) => ({
    closes_at: "2026-11-17T10:44:00Z",
    closed_at: null,
    summary: null,
    respondents,
  });
  const r = results([open([{ principal: { name: "bob" }, outcome: null, answer: null }])], 60);
  expect([r?.summary, r?.rows]).toEqual([null, ["bob — no answer yet"]]);
  expect(r?.footer).toStartWith("Open until 11:44; outcomes may still change.");
  // No outcome is frozen while open.
  const a = results(
    [
      open([
        {
          principal: { name: "bob" },
          outcome: null,
          answer: { id: "a1", body: "yes", at: "2026-11-17T10:31:00Z" },
        },
        { principal: { name: "spy" }, outcome: null, answer: { id: "a2" } },
        { principal: { name: "tuner" }, outcome: null, answer: null },
      ]),
    ],
    0,
  );
  expect(a?.rows).toEqual([
    'bob — answered 10:31: "yes"',
    "spy — answered (you can't read the answer)",
    "tuner — no answer yet",
  ]);
});

test("which messages offer results", () => {
  const q = { id: "q", kind: "text" };
  const digest = { id: "d", kind: "digest", reply_to: "q" };
  const answer = { id: "a", kind: "text", reply_to: "q", answer: { collection: "C" } };
  const plainReply = { id: "r", kind: "text", reply_to: "q", answer: null };
  expect(collectionOf(digest, [])).toBe("d");
  expect(collectionOf(q, [q, plainReply])).toBeUndefined();
  expect(collectionOf(q, [q, answer])).toBe("q");
  expect(collectionOf(plainReply, [])).toBeUndefined();
});

const RUSTLS =
  "cannot reach the server: error sending request: invalid peer certificate: UnknownIssuer";

test("an untrusted certificate is told apart, and what each notice says", () => {
  expect(n.untrusted(RUSTLS)).toBe(true);
  expect(n.untrusted("The certificate was not trusted.")).toBe(true);
  expect(n.untrusted("certificate verify failed: self-signed certificate")).toBe(true);
  // Bun's own words.
  expect(n.untrusted("cannot reach the server: unable to verify the first certificate")).toBe(true);
  expect(n.untrusted("cannot reach the server: connection refused")).toBe(false);
  // Not a trust question.
  expect(n.untrusted("certificate expired")).toBe(false);
  expect([n.host("https://hitmeup.local:8443/x"), n.host("hitmeup.local")]).toEqual([
    "hitmeup.local:8443",
    "hitmeup.local",
  ]);
  const refused = n.signInAgain("auth.invalid: Invalid credentials.", "https://h");
  expect(refused).toBe(
    "This device's sign-in is no longer accepted (the server says: auth.invalid: Invalid credentials.). Sign in again to continue; if that is refused too, ask the server's admin.",
  );
  // No cause is guessed.
  expect(refused).not.toContain("revoked");
  expect(n.signInAgain(RUSTLS, "https://h")).toEndWith("add it below. Nothing was sent.");
  expect(n.signInAgain("client.config: bad", "https://h")).toBe(
    "Sign in again: client.config: bad",
  );
  expect(n.signInFailed(RUSTLS, "https://hitmeup.local")).toBe(
    "The server's certificate isn't trusted by this computer (hitmeup.local). Ask the admin for the CA file, then add it below. Nothing was sent.",
  );
  expect(n.signInFailed("auth.expired: x", "s")).toStartWith("The approval code expired");
  expect(n.signInFailed("auth.denied: x", "s")).toBe("The sign-in was denied in the browser.");
  expect(n.signInFailed("other", "s")).toBe("other");
  expect(n.offlineLine("timeout", "https://h", 7)).toBe("Offline · trying again in 7 s");
  expect(n.offlineLine(RUSTLS, "https://h", 7)).toEndWith(
    "add it in Settings › Servers. Nothing was sent.",
  );
  expect(n.lostAccess("#release")).toBe(
    "You don't have access to #release any more. Messages you had loaded stay hidden.",
  );
});

test("a typed address becomes a safe origin", () => {
  expect(serverOrigin(" hitmeup.local ")).toBe("https://hitmeup.local");
  expect(serverOrigin("https://Team.Example.com/")).toBe("https://team.example.com");
  expect(serverOrigin("http://localhost:8080")).toBe("http://localhost:8080");
  expect(serverOrigin("https://h.example:443")).toBe("https://h.example");
  for (const bad of [
    "",
    "   ",
    "http://team.example.com",
    "ftp://x",
    "https://h/path",
    "https://u:p@h",
  ]) {
    expect(() => serverOrigin(bad)).toThrow();
  }
});

test("the countdown and the device name", () => {
  expect(countdown(581_000)).toBe("the code expires in 9:41");
  expect(countdown(1)).toBe("the code expires in 0:01");
  expect(countdown(0)).toBe("the code expired: start again");
  expect(deviceName((k) => (k === "HOSTNAME" ? "alex-mbp " : undefined))).toBe("alex-mbp");
  expect(deviceName((k) => (k === "HITMEUP_DEVICE_NAME" ? "Studio" : undefined))).toBe("Studio");
  expect(deviceName(() => undefined)).toBe("desktop");
});

test("only a page on the chosen origin is opened", () => {
  const o = "https://hitmeup.example";
  expect(approvalUrl("https://hitmeup.example/device?code=K", o)).toBe(
    "https://hitmeup.example/device?code=K",
  );
  expect(approvalUrl("https://HITMEUP.example:443/device", o)).toBe(
    "https://hitmeup.example/device",
  );
  expect(approvalUrl("http://127.0.0.1:8080/device", "http://127.0.0.1:8080")).toBe(
    "http://127.0.0.1:8080/device",
  );
  for (const bad of [
    "file:///etc/passwd",
    "x-app://hitmeup.example/device",
    "javascript:alert(1)",
    "https://evil.example/device",
    "https://hitmeup.example.evil.example/device",
    "https://user@hitmeup.example/device",
    "http://hitmeup.example/device",
    "https://hitmeup.example:8443/device",
    "https://hitmeup.example/dev ice",
    "https://hitmeup.example/a\\b",
    "https://hitmeup.example#x",
  ]) {
    expect(() => approvalUrl(bad, o)).toThrow();
  }
});

test("appearance: nothing kept or damaged is dark, each choice is kept, the system choice follows the system", () => {
  const d = tempDir();
  expect(kept.load(d)).toBe("dark");
  writeFileSync(join(d, appearance.APPEARANCE), "{not json");
  expect(kept.load(d)).toBe("dark");
  writeFileSync(join(d, appearance.APPEARANCE), '"sepia"');
  expect(kept.load(d)).toBe("dark");
  // The directory is made when missing.
  const dir = join(tempDir(), "desktop");
  for (const a of appearance.ALL) {
    kept.save(dir, a);
    expect(kept.load(dir)).toBe(a);
    expect(appearance.parse(a)).toBe(a);
  }
  expect(appearance.isLight("dark", true)).toBe(false);
  expect(appearance.isLight("light", false)).toBe(true);
  expect([appearance.isLight("system", true), appearance.isLight("system", false)]).toEqual([
    true,
    false,
  ]);
});
