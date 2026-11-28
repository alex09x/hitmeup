/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shared by the agent boards' desk tests (crates/hitmeup-desktop
// tests/common/agent.rs): a DM `D5` with the agent `builder` (id
// `id-builder`), its messages, traces, devices and view.

import { expect } from "bun:test";
import type { AgentAct, Cmd, Res } from "../src/protocol.ts";
import { open } from "../src/ui/desk-newdm.ts";
import { page, type Rig } from "./support.ts";

/** A message in the DM `D5`. */
export const inDm = (id: string, seq: number, from: [string, string], body: string) => ({
  id,
  seq,
  project_id: "P",
  chat: { kind: "dm", id: "D5", name: "dm" },
  from: { name: from[0], kind: from[1] },
  body,
  deleted: null as unknown,
  hops: seq - 1,
  created_at: `2026-11-17T10:${String(seq).padStart(2, "0")}:00Z`,
  attachments: [],
});

/** `m`, deleted. */
export const deleted = (m: ReturnType<typeof inDm>) => ({
  ...m,
  deleted: { by: "alex", at: "2026-11-17T10:30:00Z" },
  body: null,
});

/** The DM `D5` holds `msgs` now (sent as the network side sends a change). */
export function load(r: Rig, msgs: unknown[]): void {
  const l = r.live.beginChat(["P", "dm:D5"]);
  r.live.finishChat(l, page(msgs));
  r.sync();
}

/** The DM with builder in a chat list. */
export const builderDm = () => ({
  kind: "dm",
  id: "D5",
  ref: "D5",
  peers: ["id-builder"],
  with: [{ name: "builder", kind: "agent", id: "id-builder" }],
  last: null,
  for_you: 0,
  for_you_more: false,
});

/** The traces asked: (message, generation). */
export const traces = (cmds: Cmd[]): [string, number][] =>
  cmds.flatMap((c) => (c.c === "trace" ? [[c.message, c.generation] as [string, number]] : []));

export const traced = (cmds: Cmd[]) => traces(cmds).map(([m]) => m);
export const deviceGens = (cmds: Cmd[]) =>
  cmds.flatMap((c) => (c.c === "agent_devices" ? [c.generation] : []));
export const viewGens = (cmds: Cmd[]) =>
  cmds.flatMap((c) => (c.c === "agent" ? [c.generation] : []));

export const devicesAs = (r: Rig, generation: number, devices: Res<unknown>) =>
  r.event({ e: "agent_devices", project: "P", agent: "id-builder", generation, devices });

export const viewAs = (r: Rig, generation: number, view: Res<unknown>) =>
  r.event({ e: "agent", project: "P", agent: "id-builder", generation, view });

export const tracedAs = (r: Rig, message: string, generation: number, trace: Res<unknown>) =>
  r.event({ e: "trace", project: "P", message, generation, trace });

/** A trace of builder's delivery in `state`, held by `lease` or not. */
export function trace(message: string, state: string, lease?: string): unknown {
  return {
    message_id: message,
    items: [
      {
        recipient: { id: "id-builder", name: "builder" },
        attention: "wake",
        reason: "dm",
        state,
        acked_at: state === "acked" ? "2026-11-17T10:21:00Z" : null,
        read_at: null,
        retired: null,
        lease: lease === undefined ? null : { session: lease, until: "2026-11-17T10:40:00Z" },
        handled_by: "01JS2SSSSSSSSSSSSSSSSSSSS2",
      },
    ],
  };
}

/** Devices `names` of builder, all seen at 10:20. */
export const devicesOf = (names: string[]) => ({
  items: names.map((n, i) => ({
    id: `D${i}`,
    name: n,
    fingerprint: "SHA256:ab",
    last_seen_at: "2026-11-17T10:20:00Z",
    revoked_at: null,
  })),
});

/** builder's view, owned by `owner`. */
export const agentView = (owner: string, paused: boolean): Record<string, unknown> => ({
  id: "id-builder",
  name: "builder",
  kind: "agent",
  roles: ["developer"],
  about: "Builds for shop",
  capabilities: ["dm", "post"],
  owner: { id: `id-${owner}`, name: owner },
  paused,
  created_at: "2026-11-02T09:00:00Z",
});

/** Open the first direct chat of the sidebar. */
export function openDm(r: Rig): void {
  const dm = r.desk.sidebar()?.direct[0];
  if (dm === undefined) throw new Error("no DM is listed");
  open(r.desk, dm);
  r.desk.draw();
}

/** The DM with builder open, then its profile from the panel, answered: the DM's devices read and the profile's (view, devices) reads. */
export function profile(r: Rig, v: unknown, devices: Res<unknown>): [number, [number, number]] {
  openDm(r);
  const dm = deviceGens(r.asked())[0] ?? 0;
  r.click("Profile");
  const asked = r.asked();
  const [gv, gd] = [viewGens(asked)[0] ?? 0, deviceGens(asked)[0] ?? 0];
  expect(r.desk.pane).toEqual({ pane: "profile" });
  viewAs(r, gv, { ok: true, value: v });
  devicesAs(r, gd, devices);
  return [dm, [gv, gd]];
}

/** The actions asked: (action, generation). */
export const acts = (r: Rig): [AgentAct, number][] =>
  r
    .asked()
    .flatMap((c) => (c.c === "agent_act" ? [[c.act, c.generation] as [AgentAct, number]] : []));
