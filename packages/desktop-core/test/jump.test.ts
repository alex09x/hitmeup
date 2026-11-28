/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// "Jump anywhere" without a window (crates/hitmeup-desktop-core
// tests/jump.rs): a match ignores case (also outside ASCII) and marks what
// matched; a name's start beats a word's start beats the inside; `#`, `@` and
// `>` narrow the search; the viewer is never found; messages come only from
// what is loaded, newest first. Ranges are string offsets (UTF-16 units).

import { expect, test } from "bun:test";
import {
  excerpt,
  find,
  jump,
  type Member,
  membersFromList,
  mode,
  type Sources,
} from "../src/jump.ts";
import { type Sidebar, sidebarOf as sidebarFromChats } from "../src/present.ts";

const r = (start: number, end: number) => ({ start, end });

test("a match ignores case and ranks the start first", () => {
  expect(find("builder", "BUI")).toEqual([0, r(0, 3)]);
  expect(find("the build-bot", "bui")).toEqual([1, r(4, 7)]);
  expect(find("rebuild", "bui")).toEqual([2, r(2, 5)]);
  expect(find("rebuild bui", "bui")).toEqual([1, r(8, 11)]);
  expect(find("Ölgas Bot", "ölga")).toEqual([0, r(0, 4)]);
  expect(find("СБОРКА", "сбор")).toEqual([0, r(0, 4)]);
  expect(find("builder", "x")).toBeUndefined();
  expect(find("builder", "  ")).toBeUndefined();
  expect(mode("#ops")).toEqual(["chats", "ops"]);
  expect(mode(" @bob")).toEqual(["people", "bob"]);
  expect(mode(">ask")).toEqual(["commands", "ask"]);
  expect(mode("bui")).toEqual(["all", "bui"]);
});

const member = (project: string, name: string, kind: string, roles: string[]) => ({
  id: `${project}-${name}`,
  name,
  kind,
  roles,
  role: null,
  about: null,
  created_at: "2026-11-17T09:00:00Z",
});

const msg = (project: string, chat: string, id: string, at: string, body: string) => ({
  id,
  seq: 1,
  project_id: project,
  chat: { kind: "group", id: chat, name: chat },
  from: { name: "builder", kind: "agent" },
  body,
  deleted: null,
  created_at: at,
});

const empty = { people: [], chats: [], messages: [] };

test("a query finds people, chats and loaded messages", () => {
  const members = new Map<string, Member[]>([
    [
      "S",
      membersFromList("S", {
        items: [
          member("S", "alex", "human", []),
          member("S", "builder", "agent", ["developer"]),
          member("S", "rebuilt", "human", []),
        ],
      }),
    ],
    ["L", membersFromList("L", { items: [member("L", "build-bot", "agent", [])] })],
  ]);
  const chats = (p: string, names: string[]) =>
    sidebarFromChats(p, {
      items: names.map((n) => ({ kind: "group", id: n, name: n, ref: `#${n}`, for_you: 0 })),
    });
  const sidebars = new Map<string, Sidebar>([
    ["S", chats("S", ["ops", "builds"])],
    ["L", chats("L", ["ci"])],
  ]);
  const src: Sources = {
    projects: [
      ["S", "shop"],
      ["L", "lab"],
    ],
    sidebars,
    members,
    me: "alex",
    loaded: [
      [
        ["S", "group:ops"],
        [
          msg("S", "ops", "m1", "2026-11-17T09:43:00Z", "Build 812 is green\non linux"),
          msg("S", "ops", "m2", "2026-11-17T09:44:00Z", "nothing here"),
        ],
      ],
      [
        ["L", "group:ci"],
        [msg("L", "ci", "m3", "2026-11-17T10:00:00Z", "Who owns the arm64 build runners?")],
      ],
    ],
    offsetMin: 0,
  };
  const f = jump("bui", src);
  expect([f.people[0]?.member.name, f.people[0]?.line]).toEqual([
    "builder",
    "shop > @shop/builder · %developer",
  ]);
  expect(f.people[1]?.member.name).toBe("build-bot");
  expect(f.people[2]?.member.name).toBe("rebuilt");
  expect(f.chats.length).toBe(1);
  expect([f.chats[0]?.row.label, f.chats[0]?.mark]).toEqual(["# builds", r(2, 5)]);
  expect(f.messages.map((m) => [m.id, m.text])).toEqual([
    ["m3", "Who owns the arm64 build runners?"],
    ["m1", "Build 812 is green on linux"],
  ]);
  const m1 = f.messages[1];
  expect(m1?.line).toBe("shop > # ops · builder · 09:43");
  expect(m1?.text.slice(m1.mark.start, m1.mark.end)).toBe("Bui");
  // The viewer is never found; `#` and `@` narrow.
  expect(jump("alex", src).people).toEqual([]);
  const chatsOnly = jump("#bui", src);
  expect(chatsOnly.people.length + chatsOnly.messages.length).toBe(0);
  expect(chatsOnly.chats.length).toBe(1);
  const peopleOnly = jump("@bui", src);
  expect(peopleOnly.chats.length + peopleOnly.messages.length).toBe(0);
  expect(peopleOnly.people.length).toBe(3);
  expect(jump(">bui", src)).toEqual(empty);
  expect(jump("", src)).toEqual(empty);
});

test("a match folds case as Unicode does", () => {
  // Capital sigma and final sigma fold alike.
  expect(find("ΟΣ", "ος")).toEqual([0, r(0, 2)]);
  expect(find("λόγος", "ΛΌΓΟΣ")?.[1]).toEqual(r(0, "λόγος".length));
  // Expansions: ß is ss, ﬁ is fi; ranges stay on the text's characters.
  expect(find("Straße", "STRASSE")).toEqual([0, r(0, "Straße".length)]);
  expect(find("the ﬁle", "fi")).toEqual([1, r(4, 5)]);
  expect(find("ſtop", "st")).toEqual([0, r(0, 2)]);
  // Full folds of every kind: ᾀ is ἀι; և is եւ.
  expect(find("ᾀ", "ἈΙ")).toEqual([0, r(0, 1)]);
  expect(find("և", "ԵՒ")).toEqual([0, r(0, 1)]);
});

test("a long message is searched whole and cut around the match", () => {
  const long = `${"x".repeat(200)} the needle at the end`;
  const src: Sources = {
    projects: [["S", "shop"]],
    sidebars: new Map(),
    members: new Map(),
    me: "alex",
    loaded: [
      [
        ["S", "group:ops"],
        [
          msg("S", "ops", "old", "2026-11-17T09:00:01Z", "needle, older"),
          msg("S", "ops", "new", "2026-11-17T09:00:01.900Z", long),
          msg("S", "ops", "mid", "2026-11-17T09:00:01.900Z", "needle too"),
        ],
      ],
    ],
    offsetMin: 0,
  };
  const f = jump("needle", src);
  // By time, not by text; a tie in a fixed order.
  expect(f.messages.map((m) => m.id)).toEqual(["mid", "new", "old"]);
  const m = f.messages[1];
  if (m === undefined) throw new Error("a hit");
  expect(m.text.startsWith("…")).toBe(true);
  expect(m.text.slice(m.mark.start, m.mark.end)).toBe("needle");
  expect([...m.text].length).toBeLessThanOrEqual(121);
  // A short line is whole.
  expect(excerpt("short", r(0, 2))).toEqual(["short", r(0, 2)]);
});
