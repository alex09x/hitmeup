/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent's DM panel, profile and how it runs, without a window
// (crates/hitmeup-desktop-core/tests/agent_panel.rs, agent_profile.rs and
// agent_runtime.rs).

import { expect, test } from "bun:test";
import { devices, newestOf, request, short } from "../src/agent-panel.ts";
import { profileDevices, profileOf } from "../src/agent-profile.ts";
import { howItRuns } from "../src/agent-runtime.ts";
import type { Json } from "../src/live.ts";
import { rfc3339Ms } from "../src/live-rows.ts";
import { messageRow } from "../src/present.ts";

const mine = (id: string, hops: number): Json => ({
  id,
  seq: 1,
  from: { name: "alex" },
  deleted: null,
  hops,
  created_at: "2026-11-17T10:02:00Z",
  body: "rebuild",
});

const trace = (state: string, lease: unknown, handled: unknown) => ({
  items: [
    {
      recipient: { id: "AG", name: "builder" },
      attention: "wake",
      reason: "dm",
      state,
      read_at: "2026-11-17T10:03:00Z",
      acked_at: "2026-11-17T10:21:00Z",
      retired: null,
      lease,
      handled_by: handled,
    },
  ],
});

test("the request panel follows its trace", () => {
  const id = "01J9AAAAAAAAAAAAAAAAAAAQ4";
  expect(short(id)).toBe("01J9…Q4");
  const m = mine(id, 0);
  const lines = (t: unknown) => request(m, t, "AG", "builder", "alex", 0)?.lines ?? [];
  // Waiting: nobody took it.
  expect(lines(trace("delivered", null, null))).toEqual([
    ["Delivery", "wake · dm"],
    ["State", "delivered"],
    ["Lease", "not taken"],
    ["Handled by", "no session yet"],
    ["Hops", "request 0"],
  ]);
  // Taken by a session until 10:12.
  const s2 = "01JS2SSSSSSSSSSSSSSSSSSSS2";
  const held = lines(trace("read", { session: s2, until: "2026-11-17T10:12:00Z" }, s2));
  expect(held.slice(1, 4)).toEqual([
    ["State", "read 10:03"],
    ["Lease", `held by ${short(s2)} until 10:12`],
    ["Handled by", short(s2)],
  ]);
  // Done: released, who handled it stays.
  const done = request(m, trace("acked", null, s2), "AG", "builder", "alex", 0);
  expect(done?.title).toBe("alex's message 01J9…Q4 (10:02) to builder");
  expect(done?.lines.slice(1, 3)).toEqual([
    ["State", "acknowledged 10:21"],
    ["Lease", "released"],
  ]);
  // Another recipient's trace: no panel.
  expect(request(m, trace("acked", null, null), "OTHER", "x", "alex", 0)).toBeUndefined();
});

test("the newest request, a trail and the devices", () => {
  const msgs = [
    mine("A", 0),
    { id: "B", from: { name: "builder" }, deleted: null },
    mine("C", 0),
    { id: "D", from: { name: "alex" }, deleted: { by: "alex" } },
  ];
  // The deleted one is not.
  expect(newestOf(msgs, "alex")?.id).toBe("C");
  const reply = {
    id: "R",
    seq: 2,
    from: { name: "builder", kind: "agent" },
    session: "01JS2SSSSSSSSSSSSSSSSSSSS2",
    hops: 1,
    body: "on it",
    deleted: null,
    created_at: "2026-11-17T10:03:00Z",
  };
  expect(messageRow(reply, 0, false).trail).toBe("session 01JS…S2 · hop 1");
  expect(messageRow({ id: "x" }, 0, false).trail).toBe("");
  const now = rfc3339Ms("2026-11-17T10:22:00Z");
  const page = {
    items: [
      { name: "mac-studio", last_seen_at: "2026-11-17T10:08:00Z", revoked_at: null },
      { name: "ram7", last_seen_at: "2026-11-17T10:21:00Z", revoked_at: null },
      { name: "old", last_seen_at: "2026-11-17T10:21:30Z", revoked_at: "2026-11-17T10:21:40Z" },
      { name: "never", last_seen_at: null, revoked_at: null },
    ],
  };
  expect(devices(page, now)).toEqual([
    { name: "ram7", seen: "seen 1 min ago", recent: true },
    { name: "mac-studio", seen: "seen 14 min ago", recent: false },
    { name: "never", seen: "never seen", recent: false },
  ]);
});

const view = (): Json => ({
  id: "AG",
  name: "builder",
  kind: "agent",
  roles: ["developer", "ci"],
  about: "Builds, tests and release checks for shop",
  capabilities: ["dm", "post"],
  owner: { id: "PB", name: "bob" },
  paused: false,
  created_at: "2026-11-02T09:00:00Z",
});

test("a profile says what the agent is and may do", () => {
  const p = profileOf(view(), "alex");
  expect(p.line).toBe(
    "Builds, tests and release checks for shop · owned by bob · member since 2 Nov",
  );
  expect(p.may).toEqual([
    ["Post in groups", true],
    ["Direct messages", true],
    ["Post to # all", false],
    ["Urgent messages", false],
    ["Invite", false],
  ]);
  expect(p.roles).toEqual(["%developer", "%ci"]);
  expect([p.mine, p.paused]).toEqual([false, false]);
  // Its owner.
  expect(profileOf(view(), "bob").mine).toBe(true);
  const bare = { ...view(), about: null, owner: null, paused: true };
  const q = profileOf(bare, "bob");
  expect([q.line, q.mine, q.paused]).toEqual(["member since 2 Nov", false, true]);
});

test("devices seen in the same minute keep the exact order", () => {
  const now = rfc3339Ms("2026-11-17T10:22:00Z");
  const dev = (id: string, at: string | null) => ({
    id,
    name: id,
    fingerprint: "SHA256:ab",
    last_seen_at: at,
    revoked_at: null,
  });
  // Given oldest first; 10 s apart; one never seen.
  const page = {
    items: [
      dev("never", null),
      dev("older", "2026-11-17T10:20:10Z"),
      dev("newer", "2026-11-17T10:20:20Z"),
    ],
  };
  expect(profileDevices(page, now).map((d) => d.id)).toEqual(["newer", "older", "never"]);
  // The DM panel too.
  expect(devices(page, now).map((d) => d.name)).toEqual(["newer", "older", "never"]);
});

test("devices show their key and when last seen", () => {
  const now = rfc3339Ms("2026-11-17T10:22:00Z");
  const page = {
    items: [
      {
        id: "D1",
        name: "mac-studio",
        fingerprint: "SHA256:c01d0000000000000000000000077e3",
        last_seen_at: "2026-11-17T10:08:00Z",
        revoked_at: null,
      },
      {
        id: "D2",
        name: "ram7",
        fingerprint: "SHA256:9f2c00000000000000000000000041ab",
        last_seen_at: "2026-11-17T10:21:00Z",
        revoked_at: null,
      },
      {
        id: "D3",
        name: "gone",
        fingerprint: "SHA256:x",
        last_seen_at: null,
        revoked_at: "2026-11-17T09:00:00Z",
      },
    ],
  };
  expect(profileDevices(page, now)).toEqual([
    { id: "D2", name: "ram7", key: "SHA256:9f2c…ab", seen: "1 min ago" },
    { id: "D1", name: "mac-studio", key: "SHA256:c01d…e3", seen: "14 min ago" },
  ]);
});

const AT = "2026-11-19T17:43:00Z";

const runner = (state: string, machine: string, wake: unknown): Json => ({
  mode: "hosted",
  state,
  machine,
  program: "claude",
  timeout_s: 600,
  runs_per_hour: 10,
  runs_last_hour: 3,
  heartbeat_s: 60,
  wake_from: wake,
  reported_at: AT,
  last_run: { secs: 16, ok: true, note: "answered" },
});

function agentView(server: unknown, runners: Json[]): Json {
  const state =
    ["running", "waiting", "idle"].find((s) => runners.some((r) => r.state === s)) ?? null;
  const last = runners[0] ?? runner("stopped", "studio", "anyone");
  return {
    owner: { name: "alex" },
    wake_from: server,
    runtime: { present: runners.length > 0, state, runners, last },
  };
}

test("the owner sees where and how it runs", () => {
  const h = howItRuns(agentView([], [runner("idle", "studio", "anyone")]), 0, true);
  expect(h.live).toBe(true);
  expect(h.state).toBe("Idle on studio: it wakes when a message calls it.");
  expect(h.details.map(([k, v]) => `${k}: ${v}`)).toEqual([
    "Runs: Hosted: `hmu host` starts a run for each message that wakes it",
    "Program: claude",
    "Limits: 10 min per run · 10 runs an hour (3 used)",
    "Last run: 16 s · answered",
  ]);
  expect(h.wake).toBe("Anyone in the project");
});

test("two runners, one working, reads working", () => {
  // An idle runner never hides a working one.
  const v = agentView(
    [],
    [runner("idle", "ram7", "anyone"), runner("running", "studio", "anyone")],
  );
  expect(howItRuns(v, 120, true).state).toStartWith(
    "Working on a message since 19:43 (2 runners: ram7, studio)",
  );
});

test("not running now says its last report, and none says none", () => {
  const v = agentView([], []);
  const rt = v.runtime as Json;
  rt.last = runner("idle", "studio", "anyone");
  let h = howItRuns(v, 0, true);
  expect(h.live).toBe(false);
  expect(h.state).toBe(
    "No active reporting runner. Its last report, at 17:43 on studio, said: idle.",
  );
  // A refused reply reads as such (published, not printed).
  (rt.last as Json).last_run = { secs: 3, ok: false, note: "not answered: loop_guard.max_hops" };
  h = howItRuns(v, 0, true);
  expect(h.details.some(([k, s]) => k === "Last run" && s.includes("loop_guard"))).toBe(true);
  h = howItRuns({ wake_from: [], runtime: null }, 0, true);
  expect([h.live, h.state.startsWith("No runtime report")]).toEqual([false, true]);
});

test("who wakes it is both rules", () => {
  const one = (server: unknown, local: unknown) =>
    howItRuns(agentView(server, [runner("idle", "studio", local)]), 0, true).wake;
  // The server lets only its owner; the runner anyone.
  expect(one(["owner"], "anyone")).toBe("@alex");
  expect(one([], ["bob"])).toBe("@bob");
  expect(one(["owner", "@bob"], ["bob", "carol"])).toBe("@bob");
  expect(one(["@bob"], ["carol"])).toStartWith("Nobody");
  expect(one([], "nobody")).toStartWith("Nobody");
  expect(one(["#ops"], ["bob"])).toStartWith("Only if both allow");
  expect(one(["project"], "anyone")).toBe("Anyone in the project");
});

test("runners with their own rules and details that match the summary", () => {
  const busy = { ...runner("waiting", "ram7", ["bob"]), runs_last_hour: 10 };
  let h = howItRuns(agentView([], [runner("idle", "studio", "nobody"), busy]), 0, true);
  expect(h.state).toStartWith("Waiting");
  // The waiting runner's details.
  expect(h.details.some(([k, s]) => k === "Limits" && s.includes("(10 used)"))).toBe(true);
  expect(h.wake).toStartWith("Depends on the runner");
  expect(h.wake).toContain("on runner 2 (ram7): @bob");
  expect(h.wake).toContain("on runner 1 (studio): Nobody");
  // A failed run with no note still says it did not answer.
  const failed = { ...runner("idle", "studio", "anyone"), last_run: { secs: 16, ok: false } };
  h = howItRuns(agentView([], [failed]), 0, true);
  expect(h.details.some(([k, s]) => k === "Last run" && s === "16 s · did not answer")).toBe(true);
  // A partial list is not read as all of it.
  const partial = { ...runner("idle", "studio", ["bob"]), wake_from_partial: true };
  expect(howItRuns(agentView(["@carol"], [partial]), 0, true).wake).toStartWith("Both rules apply");
});

test("a long run says its start, and an old view is last known", () => {
  // run_s back from the last heartbeat gives the start.
  const v = agentView([], [{ ...runner("running", "studio", "anyone"), run_s: 7200 }]);
  const h = howItRuns(v, 0, true);
  expect(h.live).toBe(true);
  expect(h.state).toStartWith("Working on a message since 15:43");
  // A refresh failed: the same view is last known, never live.
  const old = howItRuns(v, 0, false);
  expect(old.live).toBe(false);
  expect(old.state).toStartWith("Last known, not up to date: Working");
});
