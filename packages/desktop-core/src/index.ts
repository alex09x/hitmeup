/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The hitmeup desktop app without its UI (crates/hitmeup-desktop-core): what
// the desktop's screens show and act on, testable without a display.
//
// - view.ts: what the window imports (plain data, free functions, `Live`
//   and its snapshots), the same in Bun and in a browser;
// - here also the network side's (Bun): `session` (the desktop's sign-in,
//   kept in a private file), `Outbox` (messages kept across restarts, one
//   idempotency key each, one writer by an OS lock), `follow` (the event
//   stream into `Live`), `takeover`, and the files of the appearance and
//   the favorites.

export * as appearanceFile from "./appearance-file.ts";
export * as favorites from "./favorites.ts";
export { afterError, follow, type Next, reconnectDelay } from "./follow.ts";
export { newId, Outbox } from "./outbox.ts";
export { clientSender, delayMs, outcome } from "./outbox-send.ts";
export type { Sender } from "./outbox-types.ts";
export * as session from "./session.ts";
export * as takeover from "./takeover.ts";
export * from "./view.ts";
