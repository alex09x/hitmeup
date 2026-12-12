/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The bounds of typed work text (crates/hitmeup-proto/src/shape.rs): every
// text a person types may be 16000 characters (owner, 2026-11-27).

export const TITLE_MAX = 120;
export const TEXT_MAX = 16_000;
export const SPEC_MAX = 64_000;
export const CRITERIA_MAX = 20;
/** One criterion may say as much as a Ticket's text. */
export const CRITERION_MAX = TEXT_MAX;
export const PLAN_MAX = 12;
/** Tickets of other Requests one plan Ticket may wait for. */
export const WAITS_FOR_MAX = 12;
export const SHAPE_BYTES = 1_600_000;
