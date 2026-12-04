/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { activity } from "@hitmeup/proto";
import { sourceOf } from "./run-activity.ts";

/**
 * How the agent's output is read: decided from the selected command first.
 * A command that streams its own events (a Claude stream-json command) is
 * read as a stream even when the role's recipe says acp; any other command
 * under an acp recipe goes through the ACP driver.
 */
export function driverOf(protocol: string | undefined, argv: string[]): activity.Source {
  const own = sourceOf(argv);
  if (protocol === "acp") return own === "claude_stream" ? own : "acp";
  return own;
}
