/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The activity the device of a live Shape Run reports (hitmeup-store
// project/work_shape/activity.rs).

import type { activity, usage } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import type { By } from "./work.ts";
import { activityEvent, keepTx, SHAPES } from "./work-run-activity.ts";
import { routeTx } from "./work-run-route.ts";
import { keepUsageTx, SHAPES as USAGE_SHAPES } from "./work-run-usage.ts";
import { findShapeRun, liveShape } from "./work-shape-attempts.ts";

/** Keep what the device of live Shape Run `id` (fence `fence`) reports. */
export function workShapeReportActivity(
  db: ProjectDb,
  id: string,
  fence: number,
  sessionId: string,
  asked: By,
  source: string | null,
  route: string | null,
  entries: readonly activity.Entry[],
  used: usage.Usage | null = null,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const run = findShapeRun(tx, id);
      if (run === null) throw new StoreError({ kind: "run_gone" });
      const r = liveShape(tx, db, run, fence, by, sessionId);
      keepTx(tx, SHAPES, id, source, entries);
      routeTx(tx, id, route);
      if (used !== null) keepUsageTx(tx, USAGE_SHAPES, id, used);
      if (entries.length > 0 || source !== null || route !== null || used !== null) {
        activityEvent(tx, "request", r.id, r.chat_id, r.state, r.rev, by.now);
      }
    }),
  );
}
