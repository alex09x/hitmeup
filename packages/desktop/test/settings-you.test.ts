/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// "You" without a display (crates/hitmeup-desktop tests/settings_you.rs; its
// member parts are in the Settings board's tests): reached from the rail
// with no project at all; the lists read when shown; a device revoked only
// when asked twice; the only passkey kept while no recovery code is left;
// an action's own read-back taken; a stopped network side said; a failed
// read asked again on the refresh, and the lists read again after a resync.

import { expect, test } from "bun:test";
import type { Cmd } from "../src/protocol.ts";
import { yours } from "../src/ui/desk-you.ts";
import { boardsRig } from "./boards-support.ts";
import type { Rig } from "./support.ts";

function lists(): [unknown, unknown] {
  const devices = {
    items: [
      { id: "D1", name: "laptop", kind: "cli", last_seen_at: null, current: false },
      { id: "D2", name: "studio", kind: "desktop", last_seen_at: null, current: true },
    ],
  };
  const keys = {
    items: [{ id: "K1", name: "Touch ID", last_used_at: null }],
    unused_recovery_codes: 0,
  };
  return [devices, keys];
}

function youRead(r: Rig): number {
  const a = r.asked();
  const [c] = a;
  if (a.length !== 1 || c?.c !== "you") throw new Error(JSON.stringify(a));
  return c.generation;
}

function youAct(r: Rig): Cmd & { c: "you_act" } {
  const a = r.asked();
  const [c] = a;
  if (a.length !== 1 || c?.c !== "you_act") throw new Error(JSON.stringify(a));
  return c;
}

const shown = (r: Rig) => yours(r.desk);

test("You is reached with no project and removes only when asked twice", () => {
  const [r] = boardsRig();
  // No project at all (a new account, or the last one left).
  r.event({ e: "projects", projects: [] });
  r.asked();
  r.click("you");
  expect(r.desk.pane).toEqual({ pane: "you" });
  r.event({ e: "you", generation: youRead(r), result: { ok: true, value: lists() } });
  const v = shown(r);
  if (v?.ok !== true) throw new Error("not shown");
  const [devices, keys] = v.value;
  expect([devices[0]?.id, devices[0]?.current, keys.length]).toEqual(["D2", true, 1]);
  expect(r.find("device-D2")?.textContent).toContain("studio (this device)");
  r.click("remove-device:D1");
  expect(r.asked()).toEqual([]);
  r.click("keep");
  r.click("remove-device:D1");
  expect(r.find("remove-device:D1")?.textContent).toBe("Revoke now");
  r.click("remove-device:D1");
  const a = youAct(r);
  expect(a.act).toEqual({ act: "revoke_device", device: "D1" });
  r.event({ e: "you_acted", generation: a.generation, result: { ok: true, value: null } });
  expect(r.find("you-done")?.textContent).toBe("Done.");
  // The only passkey, no recovery code left: said, never asked.
  r.click("remove-passkey:K1");
  expect(r.asked()).toEqual([]);
  expect(r.find("you-done")?.textContent).toContain("only passkey");
});

test("an action's own read-back counts, and a read asked later too", () => {
  const [r] = boardsRig();
  r.asked();
  r.click("you");
  r.event({ e: "you", generation: youRead(r), result: { ok: true, value: lists() } });
  r.click("remove-device:D1");
  r.click("remove-device:D1");
  const a = youAct(r).generation;
  // Shown again before the action settled: a newer read is asked.
  r.click("you");
  const b = youRead(r);
  expect(b).toBeGreaterThan(a);
  // The network side answers in the order asked: A's read-back, then B.
  const [devices, keys] = lists();
  const gone: [unknown, unknown] = [{ items: [(devices as { items: unknown[] }).items[1]] }, keys];
  r.event({ e: "you_acted", generation: a, result: { ok: true, value: null } });
  r.event({ e: "you", generation: a, result: { ok: true, value: gone } });
  const count = () => {
    const v = shown(r);
    return v?.ok === true ? v.value[0].length : -1;
  };
  expect(count()).toBe(1);
  r.event({ e: "you", generation: b, result: { ok: true, value: gone } });
  expect(count()).toBe(1);
});

test("a failed read is asked again, and a resync reads again", () => {
  const [r] = boardsRig();
  r.asked();
  r.click("you");
  r.event({ e: "you", generation: youRead(r), result: { ok: false, why: "503" } });
  expect(r.find("you-error")?.textContent).toBe("503 Trying again.");
  r.desk.refresh();
  r.event({ e: "you", generation: youRead(r), result: { ok: true, value: lists() } });
  expect(shown(r)?.ok).toBe(true);
  // A read is on its way when the projects are found again: hidden until read again.
  r.click("you");
  const before = youRead(r);
  r.event({ e: "projects", projects: [["P", "shop"]] });
  expect(shown(r)).toBeUndefined();
  const after = youRead(r);
  // The read from before comes now: not taken; the new one fails: an error, never the old list.
  r.event({ e: "you", generation: before, result: { ok: true, value: lists() } });
  expect(shown(r)).toBeUndefined();
  r.event({ e: "you", generation: after, result: { ok: false, why: "503" } });
  expect(shown(r)?.ok).toBe(false);
  // A new read after it fills the lists.
  r.desk.refresh();
  r.event({ e: "you", generation: youRead(r), result: { ok: true, value: lists() } });
  expect(shown(r)?.ok).toBe(true);
  // A failed read while lists are shown: they stay, marked not up to date.
  r.desk.refresh();
  expect(r.asked()).toEqual([]);
  r.click("you");
  r.event({ e: "you", generation: youRead(r), result: { ok: false, why: "502" } });
  expect(r.find("you-stale")?.textContent).toBe("Not up to date; trying again. 502");
  expect(r.find("device-D1")).not.toBeNull();
});

test("a stopped network side is said for You", () => {
  const [r] = boardsRig();
  r.stopped = true;
  r.click("you");
  const v = shown(r);
  expect(v?.ok === false && v.why).toContain("network side stopped");
  // Never asked again on the refresh: it cannot answer.
  r.stopped = false;
  r.desk.refresh();
  expect(r.asked()).toEqual([]);
});

test("You links to Appearance and Servers", () => {
  const [r] = boardsRig();
  r.click("you");
  r.click("you-appearance");
  expect(r.desk.pane).toEqual({ pane: "appearance" });
  r.click("you");
  r.click("you-servers");
  expect(r.desk.pane).toEqual({ pane: "servers" });
});
