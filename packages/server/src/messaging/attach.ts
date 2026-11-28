/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Attachments of a send (hitmeup-server messaging/attach.rs and
// routes/send_files.rs): the checks on the files before anything is looked
// up, and who may read an attachment's bytes besides its uploader: whoever
// may read a live message that has them. Knowing the SHA-256 grants nothing.

import { A2A_SELECTORS, handA2a } from "@hitmeup/store/src/project/a2a-task-states.ts";
import { messagesWithBlob } from "@hitmeup/store/src/project/blobs.ts";
import { filesReadable } from "@hitmeup/store/src/project/expiry.ts";
import { now as dbNow } from "@hitmeup/store/src/project/index.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { z } from "zod";
import { invalid } from "../errors.ts";
import type { InProject } from "../projects.ts";
import { canRead, chatOf } from "./chat.ts";

/** One file of a send's `attachments`: its name as shown (no path) and the SHA-256 of its content. */
export const AttachReq = z.object({ name: z.string(), sha256: z.string() });
export type AttachReq = z.infer<typeof AttachReq>;

/** Whether `name` may name an attachment: 1-255 characters, no path, nothing invisible. */
export function nameOk(name: string): boolean {
  const chars = [...name];
  return name.trim() !== "" && chars.length <= 255 && !/[/\\]/.test(name) && !chars.some(invisible);
}

/** Control characters, bidi controls and zero-width marks: what doesn't print as itself. */
function invisible(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  const within = (lo: number, hi: number) => c >= lo && c <= hi;
  return (
    within(0, 0x1f) ||
    within(0x7f, 0x9f) ||
    within(0x200b, 0x200f) ||
    within(0x2028, 0x202e) ||
    within(0x2060, 0x206f) ||
    c === 0xfeff
  );
}

/** Refuse too many files, two with one name, a name that can't print as itself, or a malformed hash. */
export function checkAttachments(files: readonly AttachReq[], perMessage: number): void {
  if (files.length > perMessage) throw invalid(`At most ${perMessage} attachments per message.`);
  for (const a of files) {
    // Names select a file on read: one name, one file.
    if (files.filter((b) => b.name === a.name).length > 1) {
      throw invalid(`Two attachments are named ${JSON.stringify(a.name)}; names must differ.`);
    }
    if (!nameOk(a.name) || !/^[0-9a-fA-F]{64}$/.test(a.sha256)) {
      throw invalid(
        "An attachment is {name: a file name without a path, 1-255 characters; sha256: 64 hex digits}.",
      );
    }
  }
}

/**
 * A live message the caller can read that attaches `sha256` (newest first;
 * every reference is looked at, page by page, until one is readable), or null.
 */
export function mayReadBlob(ip: InProject, sha256: string): string | null {
  let before: number | null = null;
  for (;;) {
    const page = messagesWithBlob(ip.db, sha256, before, 100);
    const last = page.at(-1);
    if (last === undefined) return null;
    before = last.seq;
    for (const { message_id: id } of page) {
      const m = message(ip.db, id);
      // Gone, or its files past their retention: no grant from it.
      if (m === null || m.deleted_at !== null || !filesReadable(ip.db, m)) continue;
      if (!canRead(ip, chatOf(ip, m), m)) continue;
      // An A2A request's files are its content: a canceled one grants nothing.
      if (m.selectors === A2A_SELECTORS && !handA2a(ip.db, m.id, dbNow(ip.db))) continue;
      return m.id;
    }
  }
}
