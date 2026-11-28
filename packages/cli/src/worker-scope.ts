/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's scope (crates/hmu/src/worker_scope.rs): while a worker runs a
// role, the role's files live in the worker's state, not where a person's
// `hmu host` or `hmu runner` keeps them. Outside a worker there is no scope,
// and every path is the native one.

import { join } from "node:path";
import type { HostConfig } from "./host-config.ts";
import type { RunOut } from "./host-reply.ts";

/** The role a worker runs now: its policy file and its state directory. */
export interface Slot {
  agentId: string;
  /** The role's policy file in the worker's state. */
  policy: string;
  /** The role's state directory. */
  state: string;
  /** How a hosted run of the role runs: the catalog's agent, not a command. */
  chat?: (cfg: HostConfig, prompt: string, cancel: Promise<string>) => Promise<RunOut>;
}

let slot: Slot | undefined;

/** The role this process runs for a worker, if any. */
export const current = () => slot;

/** Run `f` as the worker's role `s` (the worker sets it; tests too). */
export async function within<T>(s: Slot, f: () => Promise<T>): Promise<T> {
  const before = slot;
  slot = s;
  try {
    return await f();
  } finally {
    slot = before;
  }
}

/** A policy file: the role's in a worker, else `native`. */
export const policyPath = (native: string) => slot?.policy ?? native;

/** Where an agent's host files live: the role's state in a worker, else `<config>/host`. */
export const hostDir = (configDir: string, agentId: string) =>
  slot !== undefined && slot.agentId === agentId ? slot.state : join(configDir, "host");

/** Fields of earlier policy files that no longer mean anything, dropped on reading. */
const OBSOLETE = ["mode", "isolate", "unconfined", "check_hosts", "env"];

/** An earlier policy file read as today's: its obsolete fields dropped (policy_migration.rs). */
export function stripObsolete(v: unknown): unknown {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
  const out: Record<string, unknown> = { ...(v as Record<string, unknown>) };
  for (const k of OBSOLETE) delete out[k];
  return out;
}
