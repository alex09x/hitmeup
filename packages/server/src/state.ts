/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shared request state (hitmeup-server state.rs): what every handler
// reads. It grows with the routes that need more (projects, streams).

import { DEFAULT_LIMITS, type Limits } from "@hitmeup/proto";
import type { ServerDb } from "@hitmeup/store";
import { globalSettings } from "@hitmeup/store/src/server/settings.ts";
import type { Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import { type Egress, newEgress } from "./egress.ts";
import { type EventHub, newHub } from "./hub.ts";
import { type AuthLimits, authLimits } from "./limiter.ts";
import { newProjects, type Projects } from "./projects.ts";

export interface AppState {
  /** Effective configuration. */
  config: Config;
  /** The `server.db` repository. */
  db: ServerDb;
  /** Time source. */
  clock: Clock;
  /** Auth rate limits. */
  limits: AuthLimits;
  /** Message limits (body, fan-out, inbox, hops, attachments). */
  msgLimits: Limits;
  /** Tests only: a pause before every stream frame (a slow client); 0 for none. */
  streamFrameDelayMs: number;
  /** Open project databases. */
  projects: Projects;
  /** Wakes streams when something they depend on changes. */
  hub: EventHub;
  /** Where project-chosen requests (webhooks) may go. */
  egress: Egress;
  /** How often the background work runs, ms (a test server runs it often). */
  tickMs: number;
  /** Becomes true when the server stops: requests that wait answer with what they have. */
  stopping: boolean;
}

/** The background work's period of a normal server. */
export const TICK_MS = 1000;

export function newState(config: Config, db: ServerDb, clock: Clock, tickMs = TICK_MS): AppState {
  return {
    config,
    db,
    clock,
    limits: authLimits(),
    msgLimits: { ...DEFAULT_LIMITS },
    streamFrameDelayMs: 0,
    projects: newProjects(
      config.data_dir,
      () => clock.nowMs(),
      () => globalSettings(db),
    ),
    hub: newHub(),
    egress: newEgress(config.egress_allow),
    tickMs,
    stopping: false,
  };
}

/** Current time, unix ms. */
export const now = (s: AppState) => s.clock.nowMs();
