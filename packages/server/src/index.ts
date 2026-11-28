/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The hitmeup server (hitmeup-server): HTTP API, auth, fan-out and
// delivery, on Hono over Bun. `main.ts` is the `hmud` command.

export { type Env, router } from "./app.ts";
export { type Clock, fileClock, type ManualClock, manualClock, systemClock } from "./clock.ts";
export { type Config, DEFAULT_CONFIG, loadConfig } from "./config.ts";
export { errorResponse, fromStore, internal, invalid, toApi } from "./errors.ts";
export { type InitOutcome, init } from "./init.ts";
export { type AppState, newState } from "./state.ts";
