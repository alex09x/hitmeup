/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Settings board's commands on the network side (crates/hitmeup-desktop
// src/bridge_settings.rs and bridge_you.rs): a project's "Messages and files"
// (retention and style) under the typed wait; saves one at a time per project,
// each part's outcome kept (saved, refused, or unknown when no answer came),
// then read again; an invite; the account's devices and passkeys and its
// actions in one queue; one member's changes in their own queue; making an
// agent.

import { admin, type ClientError, messages } from "@hitmeup/client";
import { type Cmd, no, type Outcome, ok, type Res } from "../protocol.ts";
import type { Net, Target } from "./net.ts";
import { said, seg, uncertain } from "./said.ts";

/** Two reads under target `t`'s wait. */
async function both(net: Net, t: Target, a: string, b: string): Promise<Res<[unknown, unknown]>> {
  const left = net.waitLeft(t);
  if (left !== undefined)
    return no(`Busy; asked again in ${Math.max(Math.floor(left / 1000), 1)} s.`);
  try {
    const v: [unknown, unknown] = [
      await messages.getJson(net.client, a),
      await messages.getJson(net.client, b),
    ];
    net.loaded(t);
    return ok(v);
  } catch (e) {
    const err = e as ClientError;
    if (!err.isAuth && err.server?.status !== 403) net.hold(t, e);
    return no(said(net, e));
  }
}

const readSettings = (net: Net, p: string) =>
  both(net, ["settings", p], `/v1/projects/${seg(p)}/retention`, `/v1/projects/${seg(p)}/style`);

const readYou = (net: Net) => both(net, ["you"], "/v1/me/devices", "/v1/me/passkeys");

/** PUT `body` (if any) to `path`: what became of it. */
async function put(net: Net, path: string, body: unknown): Promise<Outcome | undefined> {
  if (body === undefined) return undefined;
  try {
    await admin.putJson(net.client, path, body);
    return { kind: "saved" };
  } catch (e) {
    const unsure = uncertain(e);
    const why = said(net, e);
    return unsure ? { kind: "unknown", why } : { kind: "refused", why };
  }
}

const done = async (net: Net, f: () => Promise<unknown>): Promise<Res<null>> => {
  try {
    await f();
    return ok(null);
  } catch (e) {
    return no(said(net, e));
  }
};

/** The queue a command runs in (keyed work in the order asked), or undefined: on its own. */
function queueOf(c: Cmd): string | undefined {
  if (c.c === "save_settings") return `settings:${c.project}`;
  if (c.c === "you" || c.c === "you_act") return "you";
  if (c.c === "member_act") return `member:${c.project}:${c.member}`;
  if (c.c === "create_agent") return `agents:${c.project}`;
  return undefined;
}

/** Run settings, account or member command `c`. */
export function handleSettings(net: Net, c: Cmd): void {
  const key = queueOf(c);
  if (key === undefined) void run(net, c);
  else net.queues.run(key, () => run(net, c));
}

async function run(net: Net, c: Cmd): Promise<void> {
  if (c.c === "settings") {
    const result = await readSettings(net, c.project);
    net.send({ e: "settings", project: c.project, generation: c.generation, result });
  } else if (c.c === "save_settings") {
    const retention = await put(net, `/v1/projects/${seg(c.project)}/retention`, c.retention);
    const style = await put(net, `/v1/projects/${seg(c.project)}/style`, c.style);
    // What the server kept now, saved or not.
    const result = await readSettings(net, c.project);
    net.send({
      e: "settings_saved",
      project: c.project,
      generation: c.generation,
      ...(retention === undefined ? {} : { retention }),
      ...(style === undefined ? {} : { style }),
    });
    net.send({ e: "settings", project: c.project, generation: c.generation, result });
  } else if (c.c === "invite") {
    let result: Res<unknown>;
    try {
      result = ok(await admin.invite(net.client, c.project, c.role));
    } catch (e) {
      result = no(said(net, e));
    }
    net.send({ e: "invited", project: c.project, generation: c.generation, result });
  } else if (c.c === "create_agent") {
    const name = c.name.trim();
    let result: Res<[string, string]>;
    try {
      const v = (await admin.postJson(net.client, `/v1/projects/${seg(c.project)}/agents`, {
        name,
      })) as {
        id?: unknown;
        name?: unknown;
      };
      result = ok([
        typeof v?.id === "string" ? v.id : "",
        typeof v?.name === "string" ? v.name : name,
      ]);
    } catch (e) {
      result = no(said(net, e));
    }
    // The agent shows among the members.
    net.mark(["members", c.project]);
    net.send({ e: "agent_created", project: c.project, generation: c.generation, result });
  } else if (c.c === "you") {
    net.send({ e: "you", generation: c.generation, result: await readYou(net) });
  } else if (c.c === "you_act") {
    const path =
      c.act.act === "revoke_device"
        ? `/v1/me/devices/${seg(c.act.device)}`
        : `/v1/me/passkeys/${seg(c.act.passkey)}`;
    const result = await done(net, () => admin.deleteJson(net.client, path));
    net.send({ e: "you_acted", generation: c.generation, result });
    net.send({ e: "you", generation: c.generation, result: await readYou(net) });
  } else if (c.c === "member_act") {
    const path = `/v1/projects/${seg(c.project)}/members/${seg(c.member)}`;
    const a = c.act;
    const result = await done(net, () =>
      a.act === "role"
        ? admin.patchJson(net.client, path, { role: a.role })
        : admin.deleteJson(net.client, path),
    );
    // The members as the server has them now, done or not.
    net.mark(["members", c.project]);
    net.send({ e: "member_acted", project: c.project, generation: c.generation, result });
  }
}
