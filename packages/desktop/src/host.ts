/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the window and its network process say about sign-ins and desks (the
// Rust root's Starter, crates/hitmeup-desktop src/root.rs): the saved
// sign-in, the first run's worker, a desk's worker for the current sign-in,
// noting a signed-out device for the next sign-in of its account, staging and
// putting in place a sign-in that trusts another CA file, and this device's
// small settings files (favorites, appearance).

import type { Cmd, Event, Res, SignInCmd, SignInEvent, Who } from "./protocol.ts";

/** The window to the network process. */
export type ToHost =
  /** The first word again, for a page that reloaded (the shell asks it). */
  | { k: "hello" }
  | { k: "signin"; cmd: SignInCmd }
  | { k: "desk_start"; desk: number }
  | { k: "desk"; desk: number; cmd: Cmd }
  | { k: "desk_stop"; desk: number }
  | { k: "hand_over"; req: number }
  | { k: "stage_ca"; req: number; path?: string }
  | { k: "commit"; req: number }
  /** Keep the appearance (`dark`, `light`, `system`). */
  | { k: "appearance"; value: string }
  /** Star a project (`on`) or not, as one change of the favorites file. */
  | { k: "star"; req: number; project: string; on: boolean };

/** The network process to the window. */
export type FromHost =
  /** The first message: the saved sign-in (if any) and this device's settings. */
  | {
      k: "hello";
      who?: Who;
      appearance: string;
      favorites: string[];
      offset_min: number;
      platform: string;
    }
  | { k: "starred"; req: number; result: Res<string[]> }
  | { k: "appearance_kept"; result: Res<null> }
  | { k: "signin"; ev: SignInEvent }
  | { k: "desk"; desk: number; ev: Event }
  | { k: "handed"; req: number; result: Res<null> }
  | { k: "staged"; req: number; result: Res<Who> }
  | { k: "committed"; req: number; result: Res<Who> }
  /** The network process stopped (why): the window can do nothing more. */
  | { k: "stopped"; why: string };

/** A two-way line between the window and the network process. */
export type Line<Out, In> = { send: (m: Out) => void; onMessage: (f: (m: In) => void) => void };

/** Who a session is, for the window (no token). */
export function whoOf(s: {
  server: string;
  username: string;
  device_id: string;
  ca_file?: string | undefined;
}): Who {
  const w: Who = { server: s.server, username: s.username, device_id: s.device_id };
  if (s.ca_file !== undefined) w.ca_file = s.ca_file;
  return w;
}
