/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the window and the network side say to each other
// (crates/hitmeup-desktop src/bridge.rs Cmd, bridge_event.rs Event,
// bridge_acts.rs, bridge_you.rs, signin_net.rs). The network side is its
// own Bun process; every value here is plain JSON. Tokens never reach the
// window: it knows a sign-in by its server, account and device only.

import type { ChatRow } from "@hitmeup/desktop-core/src/present.ts";

/** A result as JSON: `ok` with the value, or why not. */
export type Res<T> = { ok: true; value: T } | { ok: false; why: string };

export const ok = <T>(value: T): Res<T> => ({ ok: true, value });
export const no = <T = never>(why: string): Res<T> => ({ ok: false, why });

/** `f()`, or why it threw. */
export function tryRes<T>(f: () => T): Res<T> {
  try {
    return ok(f());
  } catch (e) {
    return no(e instanceof Error ? e.message : String(e));
  }
}

/** A sign-in as the window may know it (no token). */
export type Who = { server: string; username: string; device_id: string; ca_file?: string };

/** What an agent's owner may do to it (the AgentProfile board). */
export type AgentAct = { act: "pause" } | { act: "resume" } | { act: "revoke"; device: string };

/** What the person may do with an outbox entry (by its id). */
export type OutboxAction =
  | { act: "retry"; id: string }
  | { act: "stop"; id: string }
  | { act: "resend"; id: string }
  | { act: "cancel"; id: string }
  | { act: "give_up_takeover" }
  | { act: "alias"; project: string; name: string; id: string };

/** What the person may do to their account (Settings, You). */
export type YouAct =
  | { act: "revoke_device"; device: string }
  | { act: "remove_passkey"; passkey: string };

/** What an owner or admin may do to a member. */
export type MemberAct = { act: "role"; role: string } | { act: "remove" };

/** A chat row as the window opens it. */
export type ChatRowData = ChatRow;

/** What the window asks the desk's network side. */
export type Cmd =
  | { c: "open"; row: ChatRowData }
  | { c: "send"; submission: string; project: string; request: unknown }
  | { c: "ack"; project: string; message: string }
  | { c: "outbox"; action: OutboxAction }
  | { c: "trace"; project: string; message: string; generation: number }
  | { c: "agent_devices"; project: string; agent: string; generation: number }
  | { c: "agent"; project: string; agent: string; generation: number }
  | { c: "agent_act"; project: string; agent: string; act: AgentAct; generation: number }
  | { c: "new_project"; name: string; key: string }
  | { c: "join_invite"; invite: string }
  | { c: "settings"; project: string; generation: number }
  | {
      c: "save_settings";
      project: string;
      generation: number;
      retention?: unknown;
      style?: unknown;
    }
  | { c: "invite"; project: string; role: string; generation: number }
  | { c: "you"; generation: number }
  | { c: "you_act"; act: YouAct; generation: number }
  | { c: "member_act"; project: string; member: string; act: MemberAct; generation: number }
  | { c: "retry_now" }
  | { c: "upload"; project: string; file: number; path: string; size: number }
  | { c: "cancel_upload"; file: number }
  | { c: "results"; project: string; key: string; after?: string; generation: number }
  | { c: "pin"; project: string; message: string; on: boolean; generation: number }
  | { c: "group"; project: string; group: string; generation: number }
  | {
      c: "group_add";
      project: string;
      group: string;
      member: string;
      name: string;
      generation: number;
    }
  | { c: "create_agent"; project: string; name: string; generation: number }
  /** A one-time link that signs this account in to the web board at `next` (a path under /app). */
  | { c: "board"; next: string };

/** What became of a settings part sent (desktop-core settings Outcome). */
export type Outcome = unknown;

/** What the window learns from the desk's network side. */
export type Event =
  | { e: "projects"; projects: [string, string][] }
  | { e: "chats"; project: string; chats: unknown }
  | { e: "members"; project: string; members: unknown }
  /** The network side's Live changed: its whole state now. */
  | { e: "changed"; live: unknown }
  | { e: "status"; line: string }
  | { e: "connection"; offline?: { until: number; why: string } }
  | {
      e: "group";
      project: string;
      group: string;
      generation: number;
      result: Res<unknown>;
      added?: Res<string>;
    }
  | { e: "message_changed"; project: string; message: string }
  | { e: "upload"; file: number; state: unknown }
  | { e: "results"; generation: number; result: Res<unknown> }
  | { e: "pinned"; generation: number; result: Res<null> }
  | { e: "agent_created"; project: string; generation: number; result: Res<[string, string]> }
  | { e: "kept"; submission: string; result: Res<string> }
  | { e: "outbox"; result: Res<unknown[]> }
  | { e: "takeover"; why?: string }
  | { e: "chat_loaded"; key: unknown }
  | { e: "chat_failed"; key: unknown; why: string; gone: boolean }
  | { e: "sign_in"; why: string }
  | { e: "trace"; project: string; message: string; generation: number; trace: Res<unknown> }
  | {
      e: "agent_devices";
      project: string;
      agent: string;
      generation: number;
      devices: Res<unknown>;
    }
  | { e: "project_joined"; result: Res<[string, string]>; uncertain: boolean }
  | { e: "settings"; project: string; generation: number; result: Res<[unknown, unknown]> }
  | {
      e: "settings_saved";
      project: string;
      generation: number;
      retention?: Outcome;
      style?: Outcome;
    }
  | { e: "invited"; project: string; generation: number; result: Res<unknown> }
  | { e: "you"; generation: number; result: Res<[unknown, unknown]> }
  | { e: "you_acted"; generation: number; result: Res<null> }
  | { e: "member_acted"; project: string; generation: number; result: Res<null> }
  | { e: "agent"; project: string; agent: string; generation: number; view: Res<unknown> }
  /**
   * The network process to the shell only: the board's link asked for, or
   * why there is none. The shell opens it and tells the page `board` in its
   * place (src/shell/board-url.ts takeBoard): the page never gets the link.
   */
  | { e: "board_link"; result: Res<BoardLink> }
  /** The shell to the page: the board opened, or why not. */
  | { e: "board"; result: Res<null> };

/** A desk's status once the network side has stopped (nothing it asks is answered any more). */
export const NETWORK_STOPPED = "the network side stopped";

/**
 * A one-time link to the web board, with the sign-in's own server (the board
 * window opens only links of it) and the CA (PEM) that sign-in's client read
 * from its CA file and trusts besides the system's, if any (the board window
 * trusts it for that server only).
 */
export type BoardLink = { url: string; server: string; ca?: string };

/** What the first run asks (signin_net.rs SignInCmd). */
export type SignInCmd =
  | { c: "begin"; attempt: number; origin: string; ca_file?: string }
  | { c: "cancel" };

/** What the first run learns, each about attempt `attempt`. */
export type SignInEvent =
  | { e: "code"; attempt: number; user_code: string; url: string; expires_at: number }
  | { e: "done"; attempt: number; who: Who }
  | { e: "failed"; attempt: number; why: string };
