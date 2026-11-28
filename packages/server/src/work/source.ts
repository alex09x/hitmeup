/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Runner's presence (hitmeup-server work/source.rs): a poll that found
// nothing is kept, so the board shows the Runner is there.

import type { Provider } from "@hitmeup/proto";
import { workRunnerPoll } from "@hitmeup/store/src/project/work-sources.ts";
import type { InProject } from "../projects.ts";

/** A Runner that polled and found nothing: kept as its presence. Never fails the poll. */
export function idle(
  ip: InProject,
  session: string,
  method: string,
  machine: string | null,
  provider: Provider | null,
): void {
  try {
    workRunnerPoll(ip.db, ip.me.id, session, method, machine, provider);
  } catch (e) {
    console.warn(`Runner presence: ${String(e)}`);
  }
}
