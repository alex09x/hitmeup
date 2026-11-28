/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What of a remote agent's answer is kept, chosen before any I/O
// (hitmeup-server a2a/outbound_import.rs, `plan` and `body`): text and data
// parts form the text; file parts (inline, or by URL) are kept only with an
// allowed, unique name, within the size and count limits, one slot kept for
// the whole text when it (with the notes for the files left out) is cut; the
// rest becomes a bracketed note, never fetched. The text over the message
// limit is cut, its whole kept as a file.

import { checkBody, type Limits } from "@hitmeup/proto";
import { nameOk } from "../messaging/attach.ts";
import { media } from "./parts.ts";

type Json = Record<string, unknown>;

/** Where a file's bytes are. */
export type Src = { raw: Uint8Array } | { url: string };

/** A file to keep: its name, type and bytes' source. */
export interface PlanFile {
  name: string;
  mime: string | null;
  src: Src;
}

/** What an answer says. */
export interface Plan {
  texts: string[];
  notes: string[];
  files: PlanFile[];
}

const joined = (texts: readonly string[], notes: readonly string[]) =>
  [...texts, ...notes].join("\n");

/** The text of the plan's parts with its notes. */
export const textOf = (p: Plan) => joined(p.texts, p.notes);

/** A name as it may be printed in a note. */
export function shown(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is dropped.
  return [...name.replace(/[\u0000-\u001f\u007f-\u009f]/g, "")].slice(0, 80).join("");
}

const tooMany = (name: string) => `[${shown(name)}: not kept: too many files]`;

const fits = (text: string, limits: Limits) => {
  try {
    checkBody(text, limits);
    return true;
  } catch {
    return false;
  }
};

/** Standard base64 with padding, strictly; null when it is not. */
function unb64(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  const b = Buffer.from(s, "base64");
  return b.toString("base64") === s ? new Uint8Array(b) : null;
}

/** The last path segment of `url`, if it is a URL with one. */
function lastSegment(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    // As the url crate gives it: still percent-encoded.
    const last = new URL(url).pathname.split("/").at(-1) ?? "";
    return last === "" ? null : last;
  } catch {
    return null;
  }
}

/** Choose what of `msg` is kept, before anything is fetched or decoded. */
export function plan(limits: Limits, msg: Json): Plan {
  const p: Plan = { texts: [], notes: [], files: [] };
  const parts = (Array.isArray(msg.parts) ? msg.parts : []) as Json[];
  // First the text, and the files that can't be kept whatever the count.
  const candidates: PlanFile[] = [];
  parts.forEach((part, i) => {
    if (typeof part.text === "string") {
      p.texts.push(part.text);
      return;
    }
    if (part.data !== undefined && part.data !== null) {
      p.texts.push(JSON.stringify(part.data));
      return;
    }
    // Its name: given, or the URL's last path segment, or file-N.
    const name =
      typeof part.filename === "string"
        ? part.filename
        : (lastSegment(part.url) ?? `file-${i + 1}`);
    const mime = media(typeof part.mediaType === "string" ? part.mediaType : null);
    let src: Src;
    if (typeof part.raw === "string") {
      if (Math.floor(part.raw.length / 4) * 3 > limits.attachmentBytes + 3) {
        p.notes.push(`[${shown(name)}: not kept: too large]`);
        return;
      }
      const b = unb64(part.raw);
      if (b === null || b.length > limits.attachmentBytes) {
        p.notes.push(`[${shown(name)}: not kept: too large or not base64]`);
        return;
      }
      src = { raw: b };
    } else if (typeof part.url === "string") {
      src = { url: part.url };
    } else {
      return;
    }
    if (!nameOk(name)) {
      p.notes.push("[a file: not kept: its name is not allowed]");
      return;
    }
    if (candidates.some((c) => c.name === name)) {
      p.notes.push(`[${shown(name)}: not kept: the name repeats]`);
      return;
    }
    candidates.push({ name, mime, src });
  });
  // A slot for the whole text when it will be cut, judged with the notes the
  // files left out add: fewer slots only add notes, so a text cut with every
  // slot is cut with one less.
  const per = limits.attachmentsPerMessage;
  const notes = [...p.notes, ...candidates.slice(per).map((c) => tooMany(c.name))];
  const cut = !fits(joined(p.texts, notes), limits);
  const slots = Math.max(per - (cut ? 1 : 0), 0);
  for (const c of candidates) {
    if (p.files.length < slots) p.files.push(c);
    else p.notes.push(tooMany(c.name));
  }
  return p;
}

/** `s` cut to at most `max` UTF-8 bytes, at a character boundary. */
function fitBytes(s: string, max: number): string {
  const b = Buffer.from(s);
  if (b.length <= max) return s;
  let end = Math.max(max, 0);
  while (end > 0 && ((b[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return b.subarray(0, end).toString("utf8");
}

/** The body that fits the message limits, and the whole text when cut (within the attachment limit). */
export function body(limits: Limits, text: string): [string, string | null] {
  if (fits(text, limits)) return [text, null];
  const head = [...text].slice(0, Math.max(limits.bodyChars - 1, 0)).join("");
  // The ellipsis takes 3 bytes.
  const cut = fitBytes(head, limits.bodyBytes - 3);
  return [`${cut}…`, fitBytes(text, limits.attachmentBytes)];
}
