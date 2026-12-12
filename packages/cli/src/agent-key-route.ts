/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A chosen catalog agent with the api_key setting brings its key agent
// (agent-key.ts) to the Run; the key it read leaves the mask registry when
// the Run gives its place back. An agent without the setting is unchanged.

import { join } from "node:path";
import type { Agent } from "@hitmeup/proto";
import { state, switchOff } from "./agent-budget.ts";
import { keyAgentOf } from "./agent-key.ts";
import type { Chosen } from "./route.ts";

/** The worker state folder of machine config `config`: the agents' own folders are under it. */
export const workerStateRoot = (config: string) => join(config, "worker-state");

/** `chosen` for catalog agent `a`, with its key agent when it runs on an API key. */
export function withKey(config: string, a: Agent, chosen: Chosen): Chosen {
  if (a.api_key === undefined) return chosen;
  const setting = a.api_key;
  // The agent-budget ledger is the one routing reads (closed): a switch-off here closes the agent there.
  const key = keyAgentOf(a.name, setting, workerStateRoot(config), {
    switchOff: (name, why) => switchOff(config, name, why, Date.now()),
    off: () => state(config, a.name, setting, Date.now()).off?.reason,
  });
  const release = chosen.release;
  return {
    ...chosen,
    key,
    release: () => {
      try {
        release?.();
      } finally {
        key.forget();
      }
    },
  };
}
