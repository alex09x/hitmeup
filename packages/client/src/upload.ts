/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An upload that counts what it handed to the connection, for a progress
// bar (crates/hitmeup-client/src/upload.rs): the content goes in pieces of
// PIECE bytes, and `onSent` hears the total as the connection takes each.

import { blobPath, type Client, failure, read } from "./client.ts";
import { ClientError } from "./error.ts";

/** Bytes per piece. */
export const PIECE = 256 * 1024;

/**
 * The deadline of one counted upload, in place of 30 s for JSON calls: 50
 * MiB at a slow 0.25 Mbit/s fits. The caller watches progress for a stall
 * well before this.
 */
export const UPLOAD_DEADLINE_MS = 30 * 60 * 1000;

/** `uploadBlob`, reporting the bytes handed to the connection as they go. */
export async function uploadBlobCounted(
  c: Client,
  project: string,
  sha256: string,
  content: Uint8Array,
  mime: string,
  onSent: (bytes: number) => void,
): Promise<unknown> {
  let at = 0;
  // A pull stream: the connection asks for the next piece when it has
  // taken the last one.
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (at >= content.length) {
        ctl.close();
        return;
      }
      const end = Math.min(at + PIECE, content.length);
      ctl.enqueue(content.subarray(at, end));
      at = end;
      onSent(at);
    },
  });
  const headers = { "Content-Type": mime, "Content-Length": String(content.length) };
  const path = blobPath(project, sha256);
  const r = await c.request("PUT", path, body, headers, UPLOAD_DEADLINE_MS);
  const reply = await read(r);
  if (!r.ok) throw failure(r, reply);
  try {
    return JSON.parse(new TextDecoder().decode(reply));
  } catch (e) {
    throw ClientError.protocol((e as Error).message);
  }
}
