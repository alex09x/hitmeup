/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { ReviewOrigin } from "@hitmeup/proto";
import type { Request } from "@hitmeup/store/src/project/work.ts";
import { workPlanner } from "@hitmeup/store/src/project/work-plan-review.ts";
import { workShape } from "@hitmeup/store/src/project/work-shape.ts";
import type { InProject } from "../projects.ts";

export function planReviewOrigin(ip: InProject, request: Request): ReviewOrigin | undefined {
  if (workShape(ip.db, request.id)?.status !== "draft") return undefined;
  const planner = workPlanner(ip.db, request.id);
  if (planner === null) return undefined;
  return {
    family: planner.route_family ?? planner.family,
    model: planner.model ?? null,
    ready_at: planner.submitted_at ?? request.created_at,
  };
}
