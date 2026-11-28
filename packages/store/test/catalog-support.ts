/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Helpers of the agent catalog tests.

import { type Agent, type Catalog, CatalogShape } from "@hitmeup/proto";
import { createAccount } from "../src/server/accounts.ts";
import type { ServerDb } from "../src/server/index.ts";
import { enrollWorker } from "../src/server/workers.ts";
import { account, serverDb } from "./support.ts";

/** An agent `name` at `position`, launched by `program`. */
export function agent(name: string, position: number, program = `/usr/bin/${name}-acp`): Agent {
  return {
    name,
    command: { program, args: [] },
    protocol: "acp",
    family: "anthropic",
    description: `The ${name} agent.`,
    enabled: true,
    position,
    models: [],
    efforts: [],
  };
}

/** A catalog of `agents`, with per-agent limits (`fromEntries` keeps `__proto__` own). */
export function catalog(agents: Agent[], perAgent: [string, number][] = [], total = 3): Catalog {
  return CatalogShape.parse({
    agents,
    concurrency: { total, per_agent: Object.fromEntries(perAgent) },
  });
}

/** A server with alice's live machine, and bob. */
export function machine(): { db: ServerDb; worker: string } {
  const db = serverDb();
  createAccount(db, account("A1", "alice"));
  createAccount(db, account("A2", "bob"));
  const worker = enrollWorker(db, "A1", "mac", new Uint8Array(32).fill(1), 1).id;
  return { db, worker };
}
