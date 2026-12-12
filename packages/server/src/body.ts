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

/**
 * The raw body, at most `max` bytes (declared or sent). A body without a
 * length (chunked) is read only up to the limit: past it the read stops and
 * the request is refused, as axum's body limit does.
 */
export async function bodyBytes(
  c: Context,
  max: number = DEFAULT_LIMITS.envelopeBytes,
): Promise<Uint8Array> {
  const declared = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) throw envelopeTooLarge();
  const body = c.req.raw.body;
  if (body === null) return new Uint8Array();
  if (c.req.raw.bodyUsed) {
    // Read before through Hono, which keeps it: its copy.
    const kept = new Uint8Array(await c.req.arrayBuffer());
    if (kept.length > max) throw envelopeTooLarge();
    return kept;
  }
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw envelopeTooLarge();
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.byteLength;
  }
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
  return parseJson(await bodyBytes(c, max), schema);
}

/**
 * An optional JSON body: no bytes at all (whatever the content type) is `whenEmpty`,
 * which the schema still checks; any bytes are read once, bounded by `max` as they
 * arrive, and must be JSON that the schema accepts.
 */
export async function optionalJsonBody<S extends z.ZodType>(
  c: Context,
  schema: S,
  whenEmpty: unknown,
  max: number = DEFAULT_LIMITS.envelopeBytes,
): Promise<z.infer<S>> {
  const bytes = await bodyBytes(c, max);
  if (bytes.length === 0) return schema.parse(whenEmpty);
  if (!isJson(c.req.header("content-type") ?? null)) {
    throw invalid("Expected request with `Content-Type: application/json`");
  }
  return parseJson(bytes, schema);
}

function parseJson<S extends z.ZodType>(bytes: Uint8Array, schema: S): z.infer<S> {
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
    // A message written for the field (a custom check) is the whole answer,
    // short, with the field named; a type mismatch keeps the serde-style text.
    if (first?.code === "custom" && first.path.length > 0) {
      throw invalid(`${first.message} (field \`${first.path.join(".")}\`)`);
    }
    throw invalid(
      `Failed to deserialize the JSON body into the target type: ${first?.message ?? "invalid"}${where}`,
    );
  }
  return parsed.data;
}
