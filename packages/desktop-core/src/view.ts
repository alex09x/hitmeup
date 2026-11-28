/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the desktop's window imports (`@hitmeup/desktop-core/src/view.ts`):
// plain data and free functions, the same in Bun and in a browser. No file,
// lock, process or network code is reached from here; those are the
// network side's (index.ts adds them). A test bundles this for the browser.

export * as agentPanel from "./agent-panel.ts";
export * as agentProfile from "./agent-profile.ts";
export * as agentRuntime from "./agent-runtime.ts";
export * as appearance from "./appearance.ts";
export * as attach from "./attach.ts";
export * as firstrun from "./firstrun.ts";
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
export type { Snapshot } from "./live-snapshot.ts";
export * as notices from "./notices.ts";
export { route } from "./outbox-route.ts";
export {
  type Answer,
  AUTO_RETRY_MS,
  Entry,
  type Flushed,
  State,
  type Try,
} from "./outbox-types.ts";
export * as present from "./present.ts";
export * as projectsBoard from "./projects-board.ts";
export * as results from "./results.ts";
export type { Session } from "./session.ts";
export * as settings from "./settings.ts";
export * as settingsYou from "./settings-you.ts";
