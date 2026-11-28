/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Files, projects and settings on the desk (crates/hitmeup-desktop-core/
// tests/attach.rs, projects_board.rs, settings.rs and settings_you.rs).

import { expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_LIMITS } from "@hitmeup/proto";
import * as attach from "../src/attach.ts";
import { FAVORITES, loadFavorites, star } from "../src/favorites.ts";
import { rfc3339Ms } from "../src/live-rows.ts";
import { type Sidebar, sidebarOf } from "../src/present.ts";
import { board, cards, type Member } from "../src/projects-board.ts";
import * as settings from "../src/settings.ts";
import { mayRemove, myDevices, passkeyKept, passkeys, rolesToGive } from "../src/settings-you.ts";
import { tempDir } from "./script.ts";

// The stars race runs eight processes.
setDefaultTimeout(60_000);

const file = (state: attach.State, size: number): attach.File => ({
  id: 1,
  path: "/tmp/arm64-813.log",
  name: "arm64-813.log",
  size,
  state,
});

test("the limits are checked before sending, and the server's refusals in words", () => {
  const l = DEFAULT_LIMITS;
  expect(attach.refuse(0, 1024, l)).toBeUndefined();
  expect(attach.refuse(0, 72 * 1024 * 1024, l)).toBe(
    "72.0 MB is over the 50 MiB limit for one file",
  );
  expect(attach.refuse(10, 1, l)).toBe("Up to 10 files per message.");
  expect(attach.rules(l)).toBe(
    "Up to 10 files per message, 50 MiB each. The message is sent only when every file has arrived.",
  );
  expect(
    attach.refusal("limits.storage: The project's attachment storage (10 bytes) is full."),
  ).toEqual(["The project's file storage is full. Ask an admin.", false]);
  expect(attach.refusal("limits.attachment_too_large: An attachment is at most 5 bytes.")[1]).toBe(
    false,
  );
  expect(attach.refusal("cannot reach the server: connection reset")).toEqual([
    "Upload interrupted.",
    true,
  ]);
  expect(attach.refusal("scope.forbidden: no")).toEqual(["scope.forbidden: no", false]);
});

test("what each state says, and when a draft may go", () => {
  const mb = 1024 * 1024;
  const [says, part] = attach.line(file({ kind: "sending", sent: 31 * mb }, 48 * mb));
  expect(says).toBe("31.0 MB of 48.0 MB");
  expect(part).toBeCloseTo(31 / 48, 6);
  expect(attach.line(file({ kind: "sending", sent: 0 }, 0))[1]).toBe(1);
  expect(attach.line(file({ kind: "reading" }, 1))).toEqual(["Reading…", null]);
  const arrived = file({ kind: "arrived", sha256: "ab" }, 2048);
  expect(attach.line(arrived)).toEqual(["2.0 KB", null]);
  expect([attach.allArrived([]), attach.allArrived([arrived])]).toEqual([true, true]);
  expect(attach.allArrived([arrived, file({ kind: "reading" }, 1)])).toBe(false);
  expect(attach.named([arrived])).toEqual([{ name: "arm64-813.log", sha256: "ab" }]);
  expect(attach.named([file({ kind: "reading" }, 1)])).toBeUndefined();
});

test("names are checked as the server does, and collected content is lost files too", () => {
  expect(attach.nameRefused([], "deploy.yaml")).toBeUndefined();
  expect(attach.nameRefused(["deploy.yaml"], "deploy.yaml")).toContain("has this name");
  for (const bad of ["", "a/b", "a\\b", "evil\u202egpj.exe", "zero\u200bwidth"]) {
    expect(attach.nameRefused([], bad)).toBeDefined();
  }
  expect(attach.filesGone("address.not_found", "Nothing is at attachment a.log.")).toBe(true);
  expect(attach.filesGone("address.not_found", "Nothing is at message m1.")).toBe(false);
  expect(attach.filesGone("scope.forbidden", "attachment")).toBe(false);
  expect(
    attach.filesGone("request.invalid", "An attachment's content isn't stored any more."),
  ).toBe(true);
  expect(attach.filesGone("request.invalid", "At most 10 attachments per message.")).toBe(false);
});

const group = (id: string, name: string, forYou: number, last?: [string, string]) => ({
  kind: "group",
  id,
  name,
  ref: `#${name}`,
  last: last === undefined ? null : { id: "M", seq: 1, at: last[0], preview: last[1] },
  for_you: forYou,
  for_you_more: false,
});

/** Members as a members page gives them (the fields a card reads). */
const membersOf = (_project: string, page: { items: Member[] }): Member[] => page.items;

const memberPage = (list: [string, string, string | null][]) => ({
  items: list.map(([n, k, r]) => ({ name: n, kind: k, role: r })),
});

function world(): [[string, string][], Map<string, Sidebar>, Map<string, Member[]>] {
  const shop = {
    items: [
      group("G1", "ops", 3, ["2026-11-17T10:00:00Z", "the migration drops an index"]),
      group("G2", "all", 0, ["2026-11-16T10:00:00Z", "older"]),
    ],
  };
  const lab = { items: [group("G3", "sweeps", 1, ["2026-11-17T11:00:00Z", "sweep 14 done"])] };
  return [
    [
      ["P1", "shop"],
      ["P2", "lab"],
      ["P3", "Infra"],
    ],
    new Map([
      ["P1", sidebarOf("P1", shop)],
      ["P2", sidebarOf("P2", lab)],
      ["P3", sidebarOf("P3", { items: [] })],
    ]),
    new Map([
      [
        "P1",
        membersOf(
          "P1",
          memberPage([
            ["alex", "human", "owner"],
            ["bob", "human", "member"],
            ["builder", "agent", null],
          ]),
        ),
      ],
      [
        "P2",
        membersOf(
          "P2",
          memberPage([
            ["alex", "human", "member"],
            ["tuner", "agent", null],
          ]),
        ),
      ],
    ]),
  ];
}

test("a card says who you are, what is in it and what is new", () => {
  const [p, sb, ms] = world();
  const c = cards(p, sb, ms, "alex", new Set());
  expect([c[0]?.role, c[0]?.counts, c[0]?.for_you, c[0]?.more]).toEqual([
    "you are an owner",
    "2 people · 1 agent · 2 groups",
    3,
    false,
  ]);
  expect(c[0]?.last).toBe("# ops · the migration drops an index");
  expect(c[1]?.role).toBe("member");
  // No members yet: no role or head counts; no message: said so.
  expect([c[2]?.role, c[2]?.counts, c[2]?.last]).toEqual(["", "0 groups", "Nothing written yet"]);
  // Nothing known yet at all.
  const n = cards([["P9", "new"]], sb, ms, "alex", new Set());
  expect([n[0]?.counts, n[0]?.last]).toEqual(["", "Loading…"]);
});

test("cards are found by name and ordered three ways", () => {
  const [p, sb, ms] = world();
  const c = cards(p, sb, ms, "alex", new Set(["P3"]));
  const names = (o: Parameters<typeof board>[2], q = "") => board(c, q, o).map((x) => x.name);
  expect(names("favorites")).toEqual(["Infra", "lab", "shop"]);
  expect(names("for_you")).toEqual(["shop", "lab", "Infra"]);
  expect(names("all")).toEqual(["lab", "shop", "Infra"]);
  // Case folded.
  expect(names("all", " INF ")).toEqual(["Infra"]);
  expect(names("all", "zzz")).toEqual([]);
});

test("favorites are kept on this device", () => {
  const dir = join(tempDir(), "app");
  expect(loadFavorites(dir).size).toBe(0);
  star(dir, "P1", true);
  const now = star(dir, "P3", true);
  expect([[...now].sort(), [...loadFavorites(dir)].sort()]).toEqual([
    ["P1", "P3"],
    ["P1", "P3"],
  ]);
  expect([...star(dir, "P1", false)]).toEqual(["P3"]);
  writeFileSync(join(dir, FAVORITES), "not json");
  // Unreadable: none.
  expect(loadFavorites(dir).size).toBe(0);
});

test("stars from many apps at once are all kept", async () => {
  // Each change is read, changed and saved under one lock with its own
  // temporary file: no star is lost, the file stays whole.
  const dir = tempDir();
  const mod = join(import.meta.dir, "../src/favorites.ts");
  const code = (t: number) =>
    `const { star } = await import(${JSON.stringify(mod)}); for (let i = 0; i < 10; i++) star(${JSON.stringify(dir)}, "P${t}-" + i, true);`;
  const runs = Array.from({ length: 8 }, (_, t) =>
    Bun.spawn([process.execPath, "-e", code(t)], { stderr: "inherit" }),
  );
  expect(await Promise.all(runs.map((r) => r.exited))).toEqual(Array(8).fill(0));
  expect(loadFavorites(dir).size).toBe(80);
  // No temporary file left.
  expect(readdirSync(dir).filter((n) => n !== FAVORITES && n !== "favorites.lock")).toEqual([]);
});

const server = () =>
  settings.fromServer(
    { messages: "forever", attachments: "90d" },
    { mode: "warn", max_words: 25, locale: "en" },
  );

test("values come from the server and only changes are sent; a fresh read keeps unsaved edits", () => {
  const was = server();
  expect([was.messages, was.files, was.max_words]).toEqual(["forever", "90d", "25"]);
  // Nothing changed.
  expect(settings.changes(was, was)).toEqual([undefined, undefined]);
  const now = { ...was, files: "30d", locale: "", max_words: " 20 " };
  expect(settings.changes(now, was)).toEqual([
    { attachments: "30d" },
    { locale: "", max_words: 20 },
  ]);
  // Theirs where untouched, mine where edited.
  const theirs = { ...was, messages: "365d", files: "30d" };
  const r = settings.rebase({ ...was, files: "7d" }, was, theirs);
  expect([r.messages, r.files]).toEqual(["365d", "7d"]);
});

test("every unsaved edit names what the server has, and a partial save says what took effect", () => {
  const stored = server();
  expect(settings.unsaved(stored, stored)).toEqual([]);
  const mine = {
    ...stored,
    messages: "forever",
    files: "7d",
    mode: "off",
    locale: "",
    max_words: "20",
  };
  // Messages unchanged (forever both).
  expect(settings.unsaved(mine, stored)).toEqual([
    ["Files", "90 days"],
    ["When a sentence is too long", "Warn the agent"],
    ["Project language", "English (en)"],
    ["Longest sentence", "25 words"],
  ]);
  const ok = { kind: "saved" } as const;
  expect(settings.saveNote(ok, ok)).toBe("Saved.");
  expect(settings.saveNote(undefined, ok)).toBe("Saved.");
  expect(settings.saveNote()).toBe("Nothing changed.");
  expect(settings.saveNote(ok, { kind: "refused", why: "No." })).toBe(
    "Retention saved. Style not saved: No.",
  );
  expect(settings.saveNote(ok, { kind: "unknown", why: "503" })).toStartWith(
    "Retention saved. Style: no answer (503); it may be saved",
  );
});

test("the longest sentence is checked, and choices keep the server's own", () => {
  for (const bad of ["4", "101", "", "twenty"])
    expect(settings.problem({ ...server(), max_words: bad })).toBeDefined();
  expect(settings.problem({ ...server(), max_words: "100" })).toBeUndefined();
  expect(
    ["forever", "365d", "90d", "1d", "12h", "1h", "30m", "odd"].map(settings.lifetimeLabel),
  ).toEqual(["Forever", "1 year", "90 days", "1 day", "12 hours", "1 hour", "30 minutes", "odd"]);
  expect(settings.lifetimes("12h").at(-1)).toBe("12h");
  // Already offered.
  expect(settings.lifetimes("90d").length).toBe(7);
  expect(settings.locales("pt-BR").at(-1)?.[0]).toBe("pt-BR");
  expect(settings.locales("").length).toBe(8);
  expect([
    settings.mayEdit("owner"),
    settings.mayEdit("admin"),
    settings.mayEdit("member"),
    settings.mayEdit(undefined),
  ]).toEqual([true, true, false, false]);
  expect([
    settings.inviteRoles("owner"),
    settings.inviteRoles("admin"),
    settings.inviteRoles("member"),
  ]).toEqual([["member", "admin", "owner"], ["member", "admin"], ["member"]]);
});

test("devices show this one first, passkeys, and what a person may do to a member", () => {
  const now = rfc3339Ms("2026-11-17T10:22:00Z");
  const page = {
    items: [
      {
        id: "D1",
        name: "laptop",
        kind: "cli",
        last_seen_at: "2026-11-17T10:21:00Z",
        current: false,
      },
      {
        id: "D2",
        name: "studio",
        kind: "desktop",
        last_seen_at: "2026-11-15T10:00:00Z",
        current: true,
      },
      { id: "D3", name: "old", kind: "browser", last_seen_at: null, current: false },
    ],
  };
  const d = myDevices(page, now);
  expect(d.map((x) => x.id)).toEqual(["D2", "D1", "D3"]);
  expect(d[0]?.current).toBe(true);
  expect(d.map((x) => x.seen)).toEqual(["seen 2 days ago", "seen 1 min ago", "never seen"]);
  const one = {
    items: [
      {
        id: "K1",
        name: "Touch ID",
        created_at: "2026-11-01T00:00:00Z",
        last_used_at: "2026-11-17T08:22:00Z",
      },
    ],
    unused_recovery_codes: 0,
  };
  expect(passkeys(one, now).map((p) => [p.name, p.used])).toEqual([["Touch ID", "used 2 h ago"]]);
  // The last, no codes.
  expect(passkeyKept(one)).toBeDefined();
  expect(passkeyKept({ ...one, unused_recovery_codes: 3 })).toBeUndefined();
  expect(rolesToGive("owner", "owner", false)).toEqual(["member", "admin", "owner"]);
  expect(rolesToGive("admin", "member", false)).toEqual(["member", "admin"]);
  expect(rolesToGive("admin", "owner", false)).toEqual([]);
  expect(rolesToGive("member", "member", false)).toEqual([]);
  // Themself.
  expect(rolesToGive("owner", "member", true)).toEqual([]);
  expect([mayRemove("admin", "member", false), mayRemove("admin", "owner", false)]).toEqual([
    true,
    false,
  ]);
});
