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
// - `session`: the desktop's sign-in (a device code of kind `desktop`,
//   approved in the browser), kept in a private file.
// - `Outbox`: messages written on this device and not yet settled with the
//   server, kept across restarts, sent with one idempotency key each within
//   the server's memory of it, never called "not sent" once tried.
// - `Live`: what is for you and the loaded chats, from authoritative loads
//   and the event stream, loaded again after every reconnect.

export * as agentPanel from "./agent-panel.ts";
export * as agentProfile from "./agent-profile.ts";
export * as agentRuntime from "./agent-runtime.ts";
export * as appearance from "./appearance.ts";
export * as firstrun from "./firstrun.ts";
export { afterError, follow, type Next, reconnectDelay } from "./follow.ts";
export {
  type Change,
  type ChatKey,
  type ForYou,
  type Json,
  keyOf,
  keyText,
  mutation,
  upsert,
} from "./live.ts";
export { Live, Load, type Settled, type Target } from "./live-load.ts";
export { rfc3339Ms } from "./live-rows.ts";
export * as notices from "./notices.ts";
export { newId, Outbox } from "./outbox.ts";
export { route } from "./outbox-route.ts";
export { clientSender, delayMs, outcome } from "./outbox-send.ts";
export {
  type Answer,
  AUTO_RETRY_MS,
  type Entry,
  type Flushed,
  type Sender,
  type State,
  type Try,
} from "./outbox-types.ts";
export * as present from "./present.ts";
export * as results from "./results.ts";
export * as session from "./session.ts";
export * as takeover from "./takeover.ts";
