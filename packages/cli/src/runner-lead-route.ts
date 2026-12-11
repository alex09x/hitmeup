/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The chooser of a lead Run's agent (no Rust counterpart). In a worker it is
// the role's router. A Coordinator started by hand (`hmu runner --shape`)
// chooses among the same machine's agent catalog, with the same rule: the
// model of the setting lead_model, else the strongest at the highest effort.
// Without a catalog it takes no lead Run: its own command could honour
// neither.

import type { Env } from "./env.ts";
import { type Chosen, RefusedError, type Router } from "./route.ts";
import { catalogBlocked, chooseRun } from "./route-catalog.ts";
import { after } from "./route-limits.ts";
import { activeCatalog, still } from "./worker-catalog.ts";
import { current } from "./worker-scope.ts";

/** Why a Coordinator outside a worker takes no lead Run. */
export const STANDALONE =
  "a lead Run uses the model of the setting lead_model or the strongest of this machine's agent catalog, and this machine has no agent catalog yet: add one in Settings → Agents";

/** The chooser of a Coordinator's lead Runs on the machine's catalog, outside a worker. */
export function catalogRouter(env: Pick<Env, "configDir" | "var" | "out">): Router {
  return {
    async choose(h, now): Promise<Chosen> {
      const c = activeCatalog(env.configDir);
      if (c === undefined) throw new RefusedError({ said: STANDALONE, kept: STANDALONE });
      const chosen = await chooseRun(env.configDir, c, "shape", h, env.var, now, env.out);
      const name = chosen.agent;
      return name === undefined
        ? chosen
        : {
            ...chosen,
            still: (argv: string[]) => still(env.configDir, name, argv),
            after: (argv: string[]) => after(env.configDir, argv, undefined, env.var),
          };
    },
    async blocked(now) {
      const c = activeCatalog(env.configDir);
      return c === undefined ? STANDALONE : catalogBlocked(env.configDir, c, now);
    },
  };
}

/**
 * The chooser of this Runner's lead Runs: the worker role's router, else
 * the machine's catalog when it has one; undefined when neither exists.
 */
export function leadRouter(env: Pick<Env, "configDir" | "var" | "out">): Router | undefined {
  const slot = current();
  if (slot !== undefined) return slot.router;
  return activeCatalog(env.configDir) === undefined ? undefined : catalogRouter(env);
}
