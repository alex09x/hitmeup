/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The run time limit a hand-off tells the Runner: the project's effective
// setting for the role of the Run, so the worker role file need not hold one.

import { settings } from "@hitmeup/proto";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import type { InProject } from "../projects.ts";

/** The role that does a Run of `purpose`: a review is the reviewer's, a shape or an ask the planner's, the rest the builder's. */
export function roleOf(purpose: string): settings.RunRole {
  if (purpose === "review") return "reviewer";
  if (purpose === "shape" || purpose === "coordinate") return "planner";
  return "builder";
}

/** `{ run_limit_s }` of the effective limit of `role` in the project, to spread into a hand-off. */
export function runLimit(ip: InProject, role: settings.RunRole): { run_limit_s: number } {
  return { run_limit_s: projectSettings(ip.db)[settings.runLimitKey(role)] as number };
}
