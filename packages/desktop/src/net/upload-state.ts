/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The states of one upload as the window is told them (desktop-core
// attach's State).

import type { State } from "@hitmeup/desktop-core/src/attach.ts";

export const reading = (): State => ({ kind: "reading" });
export const sending = (sent: number): State => ({ kind: "sending", sent });
export const arrived = (sha256: string): State => ({ kind: "arrived", sha256 });
export const refused = (why: string): State => ({ kind: "refused", why });
export const interrupted = (why: string): State => ({ kind: "interrupted", why });
