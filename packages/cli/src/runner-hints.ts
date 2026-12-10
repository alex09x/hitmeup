/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The install's advice for agents (the setting `agent_tool_hints`), which the
// server puts into builder and reviewer hand-offs. The Runner shows it under
// one fixed heading; an empty or missing value adds nothing.

import { at } from "./json.ts";

/** The heading the hints stand under. */
export const TOOL_HINTS_HEADING = "# Tool hints for this install";

/** The hints section of hand-off `h`, or "" when it carries none. */
export function toolHintsSection(h: unknown): string {
  const v = at(h, "agent_tool_hints");
  const text = typeof v === "string" ? v.trim() : "";
  return text === "" ? "" : `\n${TOOL_HINTS_HEADING}\n${text}\n`;
}
