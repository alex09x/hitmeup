/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Text bounds shared by the agent catalog (crates/hitmeup-proto/src/agent.rs).

import { TEXT_MAX } from "./shape-limits.ts";

/** What an agent or a model is good at: as long as a Ticket's text. */
export const DESCRIPTION_MAX = TEXT_MAX;

/** One line of at most `max` characters, without control characters. */
export function textLine(s: string, max: number): boolean {
  return [...s].length <= max && !/\p{Cc}/u.test(s);
}
