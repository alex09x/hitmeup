/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Attaching files (crates/hitmeup-desktop-core/src/attach.rs): one file's
// state from chosen to arrived, the limits checked before anything is sent
// (the server's defaults; it decides again), what each state says, and the
// server's refusals in words. A message is sent only when every file has
// arrived.

import type { Limits } from "@hitmeup/proto";
import { size } from "./present.ts";

/**
 * What became of one file: read to know its hash (nothing sent yet); on its
 * way (bytes sent of all); arrived (its hash, what the message names);
 * refused before or by the server (no retry helps); interrupted (the
 * connection, a timeout: Retry may help).
 */
export type State =
  | { kind: "reading" }
  | { kind: "sending"; sent: number }
  | { kind: "arrived"; sha256: string }
  | { kind: "refused"; why: string }
  | { kind: "interrupted"; why: string };

/** One file of a draft; `id` is its number in this desk (an upload's answer is matched by it). */
export interface File {
  id: number;
  path: string;
  name: string;
  size: number;
  state: State;
}

const MIB = 1024 * 1024;

/** Why a file of `bytes` can't be added to a draft that has `count` files already, with `limits` (the server's defaults). */
export function refuse(count: number, bytes: number, limits: Limits): string | undefined {
  if (count >= limits.attachmentsPerMessage)
    return `Up to ${limits.attachmentsPerMessage} files per message.`;
  if (bytes > limits.attachmentBytes) {
    return `${size(bytes)} is over the ${Math.trunc(limits.attachmentBytes / MIB)} MiB limit for one file`;
  }
  return undefined;
}

/** A control character, or one of the invisible and bidi marks the server refuses in a file name. */
const INVISIBLE = /[\p{Cc}\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;

/**
 * Why `name` can't name a file of a draft whose other files are named
 * `others` (the server's own rule, checked while the draft can still be
 * corrected).
 */
export function nameRefused(others: readonly string[], name: string): string | undefined {
  const ok =
    name.trim() !== "" && [...name].length <= 255 && !/[/\\]/.test(name) && !INVISIBLE.test(name);
  if (!ok) return "This name can't name a file here; rename the file.";
  return others.includes(name)
    ? "Another file of this message has this name; rename one."
    : undefined;
}

/**
 * Whether an outbox entry refused with `code` / `why` was refused for a file
 * the server no longer has (an upload not sent in time is collected): its
 * draft can come back to be attached again.
 */
export function filesGone(code: string, why: string): boolean {
  // The access row gone, or the content collected while it still had one.
  return (
    (code === "address.not_found" && why.includes("attachment")) ||
    (code === "request.invalid" && why.includes("isn't stored any more"))
  );
}

/** The server's refusal `why` (`code: message hint`) in words, and whether trying again may help. */
export function refusal(why: string): [string, boolean] {
  if (why.startsWith("limits.storage"))
    return ["The project's file storage is full. Ask an admin.", false];
  if (why.startsWith("limits.attachment_too_large"))
    return [`Over the limit for one file: ${why}`, false];
  if (why.startsWith("cannot reach the server") || why.includes("timed out")) {
    return ["Upload interrupted.", true];
  }
  return [why, false];
}

/** What a file's line says: its state, and how far it is (0..1) while it is on its way. */
export function line(f: File): [string, number | null] {
  const s = f.state;
  if (s.kind === "reading") return ["Reading…", null];
  if (s.kind === "sending") {
    const part = f.size === 0 ? 1 : s.sent / f.size;
    return [`${size(s.sent)} of ${size(f.size)}`, Math.min(Math.max(part, 0), 1)];
  }
  if (s.kind === "arrived") return [size(f.size), null];
  return [s.why, null];
}

/** Whether every file of a draft has arrived (none: yes). */
export const allArrived = (fs: readonly File[]) => fs.every((f) => f.state.kind === "arrived");

/** A draft's files as a send names them (`[{name, sha256}]`), once all arrived. */
export function named(fs: readonly File[]): { name: string; sha256: string }[] | undefined {
  const out: { name: string; sha256: string }[] = [];
  for (const f of fs) {
    if (f.state.kind !== "arrived") return undefined;
    out.push({ name: f.name, sha256: f.state.sha256 });
  }
  return out;
}

/** The note under the files. */
export const rules = (limits: Limits) =>
  `Up to ${limits.attachmentsPerMessage} files per message, ${Math.trunc(limits.attachmentBytes / MIB)} MiB each. The message is sent only when every file has arrived.`;
