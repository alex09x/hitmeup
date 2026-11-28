/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The wake sender policy of an agent on this machine
// (crates/hmu/src/hook_policy.rs): whose messages may wake it (start a model
// turn). The others are not lost: they still reach the agent in the next
// digest and its inbox. Stored as `hooks/<agent_id>/policy.json`:
// `{"wake_from": ["alex", …]}`; no file, or no list, means anyone.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { files } from "@hitmeup/client";
import { clientAs } from "./agent.ts";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import type { Item } from "./hook-scan.ts";

/** Names (without `@`) whose messages may wake the agent; undefined: anyone. */
export interface Policy {
  wake_from?: string[];
}

const lower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Whether `item` may wake the agent. */
export const mayWake = (p: Policy, item: Item) =>
  p.wake_from === undefined || p.wake_from.some((n) => lower(n) === lower(item.from));

/** Who may wake the agent, for people. */
export function whoWakes(p: Policy): string {
  if (p.wake_from === undefined) return "anyone";
  if (p.wake_from.length === 0) return "nobody (digests only)";
  return p.wake_from.map((x) => `@${x}`).join(", ");
}

const path = (configDir: string, agentId: string) =>
  join(configDir, "hooks", agentId, "policy.json");

/**
 * The policy now: anyone when there is no file. A file that cannot be read or
 * parsed is an error, never "anyone": a configured limit must not open up
 * because the file broke.
 */
export function loadPolicy(configDir: string, agentId: string): Policy {
  const p = path(configDir, agentId);
  let text: string;
  try {
    text = readFileSync(p, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(
      `cannot read the wake policy ${p}: ${(e as Error).message}; nobody wakes the agent until it can be read`,
    );
  }
  const damaged = (why: string) =>
    new Error(
      `the wake policy ${p} is damaged (${why}); nobody wakes the agent until it is set again with \`hmu wake-policy\``,
    );
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw damaged((e as Error).message);
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw damaged("not an object");
  const keys = Object.keys(v);
  if (keys.some((k) => k !== "wake_from")) throw damaged("unknown field");
  const w = (v as { wake_from?: unknown }).wake_from;
  if (w === undefined || w === null) return {};
  if (!Array.isArray(w) || !w.every((n) => typeof n === "string"))
    throw damaged("wake_from is a list of names");
  return { wake_from: w };
}

/** Save `p` atomically. */
export function savePolicy(configDir: string, agentId: string, p: Policy): void {
  const file = path(configDir, agentId);
  files.createDir(dirname(file));
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(p, null, 2));
  renameSync(tmp, file);
}

/** A sender name as stored: no `@`, lower case; undefined if it is not a name. */
export function senderName(s: string): string | undefined {
  const n = lower(s.trim().replace(/^@+/, ""));
  return /^[a-z0-9_.-]{1,64}$/.test(n) ? n : undefined;
}

/** `hmu --as addr wake-policy [--allow NAME]… [--any | --nobody]`: set it when asked, and print it. */
export async function wakePolicy(
  env: Env,
  addr: string,
  allow: string[],
  any: boolean,
  nobody: boolean,
) {
  // The agent must be enrolled here: its id names the file.
  const { key } = await clientAs(env, addr);
  let set: Policy | undefined;
  if (any) set = {};
  else if (nobody) set = { wake_from: [] };
  else if (allow.length > 0) {
    set = {
      wake_from: allow.map((a) => {
        const n = senderName(a);
        if (n === undefined) throw fail("client.usage", `${a} is not a sender name`);
        return n;
      }),
    };
  }
  try {
    if (set) savePolicy(env.configDir, key.agent_id, set);
    const p = loadPolicy(env.configDir, key.agent_id);
    env.out(`${addr} may be woken by: ${whoWakes(p)}\n`);
  } catch (e) {
    if ((e as Error).name === "Failure") throw e;
    throw fail("client.config", (e as Error).message);
  }
}
