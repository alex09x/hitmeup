/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu --as project/agent host --answers | --retry ID | --discard ID |
// --rerun ID` (crates/hmu/src/host_admin.rs and host_admin_sources.rs): the
// answers a host keeps, and what the operator decides for a parked one:
// - `--retry`: send the same reply again on the host's next pass;
// - `--discard`: leave the message unanswered: ack it, drop the answer;
// - `--rerun`: drop the answer only: the command runs again.
// Only a parked answer takes these; any other is the host's to settle.

import { ClientError, messages } from "@hitmeup/client";
import { clientAs } from "./agent.ts";
import { load as loadKey, parseAddress } from "./agentkey.ts";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import * as answers from "./host-answers.ts";
import { gone, taken } from "./host-lease.ts";
import { printJson } from "./io.ts";
import { str } from "./json.ts";
import { line } from "./msgfmt.ts";
import {
  address,
  binding,
  type InstallSlot,
  installedSlots,
  policyPath,
  roleState,
  statePath,
} from "./worker-install.ts";
import { current, within } from "./worker-scope.ts";
import { agentReference } from "./worker-state.ts";

export type Act = { kind: "list" } | { kind: "retry" | "discard" | "rerun"; id: string };

/** How many answers of `agentId` are parked, if any. */
export function parkedCount(configDir: string, agentId: string): number | undefined {
  const n = answers.all(configDir, agentId).filter((a) => a.parked !== null).length;
  return n > 0 ? n : undefined;
}

/** Where answer `a` stands, in words. */
export function answerState(a: answers.Answer): string {
  if (a.parked !== null) return `parked (${line(a.parked.code, 64)}): ${line(a.parked.why, 400)}`;
  if (a.sent !== null) {
    const code = a.sent.refused?.[0];
    const what =
      code === answers.DISCARDED
        ? "closed by the operator"
        : code !== undefined
          ? "not answered (refused)"
          : a.sent.proposed
            ? "proposed (the chat's keeper decides)"
            : "answered";
    return `${what}, not acked yet (the host acks it)`;
  }
  if (a.tried) return "sent, not confirmed yet (the host sends it again)";
  if (a.doubt) return "not sent again yet (the host sends it; an earlier send may be there)";
  if (a.full !== null && !answers.attached(a))
    return "not sent yet: its full answer is still to store (the host does)";
  return "not sent yet (the host sends it)";
}

function lines(addr: string, all: answers.Answer[]): string {
  if (all.length === 0) return "no answers are kept\n";
  let out = "";
  for (const a of all) {
    out += `${a.id} from @${line(a.from, 64)}: ${answerState(a)}\n`;
    if (a.parked !== null) {
      const cmd = (what: string) => `  -> hmu --as ${addr} host --${what} ${a.id}`;
      const twice =
        a.tried || a.doubt || a.parked.code === "host.unconfirmed"
          ? " (it may then be there twice)"
          : "";
      out += `${cmd("retry")}   send the same reply again${twice}\n`;
      out += `${cmd("discard")} leave it unanswered: ack it, drop the answer\n`;
      out += `${cmd("rerun")}   drop the answer; the command runs again\n`;
    }
  }
  return out;
}

/** The parked answer to `id` as on disk now; a string says why the operator has no say on it. */
function parkedNow(dir: string, agent: string, id: string): answers.Answer | string {
  const a = answers.get(dir, agent, id);
  if (a === undefined) return `no answer is kept for ${id}`;
  if (a.parked === null) return `${id} is not parked: ${answerState(a)}`;
  return a;
}

/** Ack message `id` now as `addr`; a string says why it is not acked yet. */
async function ackNow(
  env: Env,
  addr: string,
  project: string,
  id: string,
): Promise<string | undefined> {
  let c: Awaited<ReturnType<typeof clientAs>>["client"];
  try {
    c = (await clientAs(env, addr)).client;
  } catch (e) {
    return (e as Error).message;
  }
  const notYet = (e: unknown) => {
    if (!(e instanceof ClientError)) return (e as Error).message;
    if (gone(e)) return undefined;
    if (taken(e)) return "another session holds the message now";
    return e.message;
  };
  try {
    const d = await messages.delivery(c, project, id, "take");
    if (str(d, "state") === "acked") return undefined;
    await messages.delivery(c, project, id, "ack");
    return undefined;
  } catch (e) {
    return notYet(e);
  }
}

async function apply(
  env: Env,
  addr: string,
  project: string,
  agent: string,
  act: Exclude<Act, { kind: "list" }>,
  asJson: boolean,
): Promise<void> {
  const dir = env.configDir;
  const driver = current() !== undefined ? "`hmu worker`" : `\`hmu --as ${addr} host\``;
  const usage = (why: string) => fail("client.usage", why);
  const id = act.id;
  let v: Record<string, unknown>;
  let text: string;
  if (act.kind === "retry") {
    const r = await answers.locked(dir, agent, () => {
      const a = parkedNow(dir, agent, id);
      if (typeof a === "string") return a;
      const twice = a.tried || a.doubt;
      Object.assign(a, { parked: null, tried: false, tried_at: null, doubt: twice });
      answers.putNext(dir, agent, a);
      return twice;
    });
    if (typeof r === "string") throw usage(r);
    const warn = r ? "; an earlier send had no answer, so it may then be there twice" : "";
    text = `${id}: its reply is sent again on the next pass of ${driver}${warn}\n`;
    v = { id, retry: true, may_duplicate: r };
  } else if (act.kind === "rerun") {
    const r = await answers.locked(dir, agent, () => {
      const a = parkedNow(dir, agent, id);
      if (typeof a === "string") return a;
      answers.remove(dir, agent, id);
      return undefined;
    });
    if (r !== undefined) throw usage(r);
    text = `${id}: its answer is dropped; the command runs again when the host takes the message (if it still waits)\n`;
    v = { id, rerun: true };
  } else {
    const r = await answers.locked(dir, agent, () => {
      const a = parkedNow(dir, agent, id);
      if (typeof a === "string") return a;
      const maybe = a.tried || a.doubt;
      const said = maybe
        ? "no further reply, by the operator's word (an earlier send may be there)"
        : "left unanswered by the operator";
      Object.assign(a, {
        parked: null,
        full: null,
        sent: { proposed: false, refused: [answers.DISCARDED, said] },
      });
      answers.putNext(dir, agent, a);
      return maybe;
    });
    if (typeof r === "string") throw usage(r);
    const what = r ? "no further reply is sent (an earlier one may be there)" : "left unanswered";
    const pending = await ackNow(env, addr, project, id);
    let kept: string | undefined;
    if (pending === undefined) {
      try {
        await answers.locked(dir, agent, () => {
          const a = answers.get(dir, agent, id);
          if (a?.sent?.refused?.[0] === answers.DISCARDED) answers.remove(dir, agent, id);
        });
      } catch (e) {
        kept = (e as Error).message;
      }
    }
    if (pending === undefined && kept === undefined)
      text = `${id}: ${what}; acked, its answer is dropped\n`;
    else if (pending === undefined)
      text = `${id}: ${what}; acked; its kept answer was not dropped (${kept}): ${driver} drops it on a later pass\n`;
    else
      text = `${id}: ${what}; saved here, not acked yet (${pending}): ${driver} acks it on a later pass\n`;
    v = {
      id,
      discarded: true,
      acked: pending === undefined,
      pending: pending ?? null,
      not_dropped: kept ?? null,
    };
  }
  if (asJson) printJson(env, v);
  else env.out(text);
}

/** Look up kept answers in the journal of the device that made them, then act. */
export async function hostAdmin(env: Env, addr: string, act: Act, asJson: boolean): Promise<void> {
  const config = env.configDir;
  const pa = parseAddress(addr);
  if (pa === undefined) throw fail("client.usage", "Use project/agent.");
  const native = loadKey(config, pa[0], pa[1]);
  const stores: [InstallSlot | undefined, answers.Answer[]][] = [];
  if (native !== undefined) stores.push([undefined, answers.all(config, native.agent_id)]);
  const devices = new Set<string>();
  for (const s of installedSlots(config)) {
    if (s.role.role !== "chat" || address(s) !== addr || devices.has(binding(s).device_id))
      continue;
    devices.add(binding(s).device_id);
    stores.push([s, answers.allAt(statePath(config, s))]);
  }
  if (stores.length === 0)
    throw fail("client.not_enrolled", `${addr} is not enrolled on this machine.`);
  if (act.kind === "list") {
    const all = stores.flatMap(([, v]) => v);
    if (!asJson) return env.out(lines(addr, all));
    return printJson(env, {
      items: all.map((a) => ({
        id: a.id,
        from: a.from,
        state: answerState(a),
        parked: a.parked === null ? null : { code: a.parked.code, why: a.parked.why },
      })),
    });
  }
  const found = stores.filter(([, items]) => items.some((a) => a.id === act.id));
  if (found.length === 0) throw fail("client.usage", `no answer is kept for ${act.id}`);
  if (found.length > 1)
    throw fail(
      "client.usage",
      `More than one device has an answer for ${act.id}. The records were kept.`,
    );
  const [slot] = found[0] as [InstallSlot | undefined, answers.Answer[]];
  if (slot === undefined)
    return apply(
      env,
      addr,
      (native as { project_id: string }).project_id,
      (native as { agent_id: string }).agent_id,
      act,
      asJson,
    );
  const key = agentReference(config, slot.grant.project, slot.role.agent);
  const scope = {
    agentId: slot.role.agent_id,
    policy: policyPath(config, slot),
    state: roleState(config, slot),
    ...(key ? { key } : {}),
  };
  return within(scope, () =>
    apply(env, addr, slot.grant.project_id, slot.role.agent_id, act, asJson),
  );
}
