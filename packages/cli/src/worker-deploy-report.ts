/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The report of a finished deploy, as the worker sends it: every step keeps its
// entry, each with a bounded log, and the whole encoded body stays under what the
// server takes in one request. A report the server has not acknowledged is kept
// (on the lane set) and sent again by a later pass: the deploy is finished and
// must never be run again for want of an answer.

import type { deploys } from "@hitmeup/client";
import type { Ended } from "./worker-deploy-steps.ts";

/** The longest output kept of one step in a report, in characters (what the server keeps of it). */
export const STEP_LOG_CHARS = 4_000;
/** The longest reason sent, in characters. */
export const REASON_CHARS = 1_000;
/** The most bytes the encoded report may be (the server takes 262144, with room kept). */
export const REPORT_MAX_BYTES = 200_000;

/** A finished deploy whose report the server has not acknowledged yet. */
export interface Unsent {
  project: string;
  id: string;
  commit: string;
  body: deploys.DeployReportBody;
  /** Whether the failure to send it was said already. */
  said: boolean;
}

/** `s` as it is when it fits `max` characters, else its last characters behind a note of what was cut. */
function cut(s: string, max: number): string {
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  const note = `[log cut: the first ${chars.length - max} of ${chars.length} characters are left out]\n`;
  return note + chars.slice(chars.length - max).join("");
}

const bytes = (body: deploys.DeployReportBody) =>
  new TextEncoder().encode(JSON.stringify(body)).length;

/**
 * The report body of `ended`: each step's log cut to the step bound, the reason
 * to its own, and, where escaping makes the encoded body too long anyway, every
 * log cut shorter until it fits. No step is dropped.
 */
export function boundReport(ended: Ended): deploys.DeployReportBody {
  const build = (max: number): deploys.DeployReportBody => ({
    outcome: ended.outcome,
    steps: ended.steps.map((s) => ({ ...s, log: cut(s.log, max) })),
    ...(ended.reason === "" ? {} : { reason: cut(ended.reason, REASON_CHARS) }),
  });
  let max = STEP_LOG_CHARS;
  let body = build(max);
  while (max > 1 && bytes(body) > REPORT_MAX_BYTES) {
    max = Math.floor(max / 2);
    body = build(max);
  }
  return body;
}
