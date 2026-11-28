/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The parts of a peer's message (hitmeup-server a2a/parts.rs): text, and
// files inline (`raw`) or by URL. A file is checked like a local attachment
// (count, name, size); its meaning for the messageId digest is its content
// hash (inline) or its reference (URL), so a replay is answered before
// anything is fetched. Then each file is fetched (a URL, through the egress
// policy: checked addresses, no proxy, no redirects, 30 s, the attachment
// limit) and stored as the peer's upload through the same path as
// `PUT …/blobs`. Data parts are not taken.

import { createHash } from "node:crypto";
import type { Limits } from "@hitmeup/proto";
import type { NewAttachment } from "@hitmeup/store/src/project/messages.ts";
import { store } from "../blob-io.ts";
import { type Denied, type Egress, resolve } from "../egress.ts";
import { requestPinned } from "../egress-client.ts";
import { checkAttachments } from "../messaging/attach.ts";
import type { AppState } from "../state.ts";
import type { Call } from "./auth.ts";
import { errorCode, type Message } from "./codec.ts";
import { internal, invalid, RpcError } from "./rpc-error.ts";

/** The most bytes of inline (`raw`) files one request carries in all; larger files go by URL. */
export const INLINE_MAX = 10 * 1024 * 1024;

/** A file of the message, not stored yet. */
export interface InFile {
  name: string;
  mime: string | null;
  source: { raw: Uint8Array } | { url: string };
}

/** A message's parts: its texts, its files, and their meaning (a text is itself; a file its hash or reference, name and type). */
export interface Parts {
  texts: string[];
  files: InFile[];
  meaning: unknown[];
}

const hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A media type as given, if it is one we keep. */
export function media(m: string | null): string | null {
  if (m === null) return null;
  const t = (m.split(";")[0] ?? "").trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused.
  return t !== "" && Buffer.byteLength(t) <= 100 && !/[\u0000-\u001f\u007f-\u009f]/.test(t)
    ? t
    : null;
}

const tooLarge = (limit: number) => invalid(`a file is at most ${limit} bytes`);

/** The parts of `m`, checked against `limits`. */
export function parseParts(m: Message, limits: Limits): Parts {
  const out: Parts = { texts: [], files: [], meaning: [] };
  m.parts.forEach((p, i) => {
    const name = (fromUrl: string | null) => {
      if (p.filename !== null) return p.filename;
      const last = fromUrl?.split("/").at(-1) ?? "";
      return last !== "" ? last : `file-${i + 1}`;
    };
    const mime = media(p.media_type);
    const c = p.content;
    if (c.kind === "text") {
      out.meaning.push(c.text);
      out.texts.push(c.text);
    } else if (c.kind === "raw") {
      if (c.raw.length > limits.attachmentBytes) throw tooLarge(limits.attachmentBytes);
      const n = name(null);
      out.meaning.push({ raw: hex(c.raw), name: n, mime, size: c.raw.length });
      out.files.push({ name: n, mime, source: { raw: c.raw } });
    } else if (c.kind === "url") {
      let u: URL;
      try {
        u = new URL(c.url);
      } catch {
        throw invalid(`not a URL: ${c.url}`);
      }
      if (u.protocol !== "http:" && u.protocol !== "https:")
        throw invalid("a file URL is http or https");
      const n = name(u.pathname);
      out.meaning.push({ url: c.url, name: n, mime });
      out.files.push({ name: n, mime, source: { url: c.url } });
    } else {
      throw new RpcError(errorCode.CONTENT_TYPE_NOT_SUPPORTED, "data parts are not taken");
    }
  });
  // Inline bytes are bounded in all: larger files go by URL.
  const inline = out.files.reduce((n, f) => n + ("raw" in f.source ? f.source.raw.length : 0), 0);
  if (inline > INLINE_MAX) {
    throw invalid(`inline files are at most ${INLINE_MAX} bytes in all: send larger files by URL`);
  }
  // Checked like local attachments: count and names (the hash is checked when stored).
  try {
    checkAttachments(
      out.files.map((f) => ({ name: f.name, sha256: "0".repeat(64) })),
      limits.attachmentsPerMessage,
    );
  } catch (e) {
    throw invalid((e as Error).message);
  }
  return out;
}

/** The bytes at `url` (through the egress policy), at most `limit`, with `bearer` if given; and the type the server gave. */
export async function fetchFile(
  egress: Egress,
  url: string,
  limit: number,
  bearer: string | null,
): Promise<[Uint8Array, string | null]> {
  const failed = (why: string) => invalid(`the file ${url} could not be fetched: ${why}`);
  let to: Awaited<ReturnType<typeof resolve>>;
  try {
    to = await resolve(egress, url);
  } catch (e) {
    throw failed((e as Denied).why ?? String(e));
  }
  const headers: Record<string, string> =
    bearer === null ? {} : { authorization: `Bearer ${bearer}` };
  let r: Awaited<ReturnType<typeof requestPinned>>;
  try {
    r = await requestPinned("GET", url, to, headers, null, 30_000, limit);
  } catch (e) {
    throw failed((e as Error).message);
  }
  if (r.status < 200 || r.status > 299) throw failed(`HTTP ${r.status}`);
  const declared = Number(r.headers["content-length"] ?? Number.NaN);
  if (r.too_large || (Number.isFinite(declared) && declared > limit)) throw tooLarge(limit);
  const ct = r.headers["content-type"];
  return [r.bytes, media(typeof ct === "string" ? ct : null)];
}

/** Bytes of fetched file buffers in use on this server (at most four files of the attachment limit at once). */
const inUse = new WeakMap<AppState, number>();

/** Fetch and store `files` as the call's peer's uploads: what to attach. A file by URL is buffered only within the server's budget. */
export async function storeFiles(
  st: AppState,
  c: Call,
  files: readonly InFile[],
): Promise<NewAttachment[]> {
  const limit = st.msgLimits.attachmentBytes;
  const room = Math.min(limit * 4, 2 ** 32 - 1);
  const out: NewAttachment[] = [];
  for (const f of files) {
    let bytes: Uint8Array;
    let mime = f.mime;
    let held = 0;
    try {
      if ("raw" in f.source) bytes = f.source.raw;
      else {
        const want = Math.min(limit, 2 ** 32 - 1);
        const used = inUse.get(st) ?? 0;
        if (used + want > room) throw RpcError.busy("the gateway is busy with other files");
        inUse.set(st, used + want);
        held = want;
        const [b, given] = await fetchFile(st.egress, f.source.url, limit, null);
        bytes = b;
        mime = mime ?? given;
      }
      const sha = hex(bytes);
      try {
        await store(
          st,
          c.db,
          c.caller.peer_id,
          sha,
          mime,
          new Blob([new Uint8Array(bytes)]).stream(),
          bytes.length,
        );
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === "limits.attachment" || code === "request.invalid")
          throw invalid((e as Error).message);
        throw internal((e as Error).message);
      }
      out.push({ name: f.name, sha256: sha, source: null });
    } finally {
      if (held > 0) inUse.set(st, (inUse.get(st) ?? held) - held);
    }
  }
  return out;
}
