/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A JSON request body (hitmeup-server error.rs ApiJson): over the envelope
// limit it is `limits.envelope`, any other rejection is `request.invalid`.
// Unknown fields are ignored, as serde does by default.

import { DEFAULT_LIMITS } from "@hitmeup/proto";
import type { Context } from "hono";
import type { z } from "zod";
import { envelopeTooLarge, invalid } from "./errors.ts";

/** Whether `type` is JSON, as axum's Json takes it (`application/json` or `application/*+json`). */
function isJson(type: string | null): boolean {
  if (type === null) return false;
  const mime = (type.split(";")[0] ?? "").trim().toLowerCase();
  return mime === "application/json" || (mime.startsWith("application/") && mime.endsWith("+json"));
}

/** The raw body, at most `max` bytes (declared or sent). */
export async function bodyBytes(
  c: Context,
  max: number = DEFAULT_LIMITS.envelopeBytes,
): Promise<Uint8Array> {
  const declared = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) throw envelopeTooLarge();
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length > max) throw envelopeTooLarge();
  return bytes;
}

/** The JSON body checked by `schema`, at most `max` bytes (the envelope, unless a route allows more). */
export async function jsonBody<S extends z.ZodType>(
  c: Context,
  schema: S,
  max: number = DEFAULT_LIMITS.envelopeBytes,
): Promise<z.infer<S>> {
  // As axum's Json: the content type is checked before the body is read.
  if (!isJson(c.req.header("content-type") ?? null)) {
    throw invalid("Expected request with `Content-Type: application/json`");
  }
  const bytes = await bodyBytes(c, max);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (e) {
    throw invalid(
      `Failed to parse the request body as JSON: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where =
      first === undefined || first.path.length === 0 ? "" : ` at \`${first.path.join(".")}\``;
    throw invalid(
      `Failed to deserialize the JSON body into the target type: ${first?.message ?? "invalid"}${where}`,
    );
  }
  return parsed.data;
}
