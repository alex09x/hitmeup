/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Projects board's commands on the network side (crates/hitmeup-desktop
// src/bridge_projects.rs): make a project, or join one with an invite (its
// link or its token). Either way the answer says which project (or why not),
// and the projects are found again so the new one is listed and followed. A
// keyed request asked again waits out the server's delay first.

import { admin } from "@hitmeup/client";
import { type Cmd, no, ok, type Res } from "../protocol.ts";
import type { Net, Target } from "./net.ts";
import { said, uncertain, waitOut } from "./said.ts";

/** The token of an invite given as its link (`…/invite/<token>`, maybe with a query) or as the token itself. */
export function inviteToken(given: string): string | undefined {
  const t = (given.trim().split(/[?#]/)[0] ?? "").replace(/\/+$/, "");
  const last = t.split("/").pop() ?? "";
  return last === "" ? undefined : last;
}

/** (id, name) of the project in `v` (at `at`, or the top level). */
function project(v: unknown, at?: string): [string, string] | undefined {
  const o = v as Record<string, unknown> | null;
  const p = (at === undefined ? o : o?.[at]) as Record<string, unknown> | null | undefined;
  return typeof p?.id === "string" && typeof p?.name === "string" ? [p.id, p.name] : undefined;
}

/** Run project command `c` on its own. */
export async function handleProjects(net: Net, c: Cmd): Promise<void> {
  let target: Target;
  if (c.c === "new_project") target = ["create", c.key];
  else if (c.c === "join_invite") target = ["create", `invite:${c.invite}`];
  else return;
  await waitOut(() => net.waitLeft(target));
  let answer: { v: [string, string] | undefined } | { e: unknown };
  if (c.c === "new_project") {
    try {
      answer = { v: project(await admin.createProject(net.client, c.name.trim(), c.key)) };
    } catch (e) {
      answer = { e };
    }
  } else {
    const t = inviteToken(c.invite);
    if (t === undefined) {
      net.send({
        e: "project_joined",
        result: no("Paste the invite link you were given."),
        uncertain: false,
      });
      return;
    }
    try {
      answer = { v: project(await admin.acceptInvite(net.client, t), "project") };
    } catch (e) {
      answer = { e };
    }
  }
  if ("e" in answer && uncertain(answer.e)) net.hold(target, answer.e);
  else net.loaded(target);
  let result: Res<[string, string]>;
  let unsure: boolean;
  if ("e" in answer) {
    unsure = uncertain(answer.e);
    result = no(said(net, answer.e));
  } else if (answer.v === undefined) {
    unsure = true;
    result = no("The server's answer has no project.");
  } else {
    unsure = false;
    result = ok(answer.v);
  }
  if (result.ok || unsure) net.rediscover.notifyOne();
  net.send({ e: "project_joined", result, uncertain: unsure });
}
