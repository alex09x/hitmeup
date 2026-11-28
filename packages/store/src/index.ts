/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// SQLite storage (hitmeup-store): `server.db`, one `project.db` per project,
// `blobs.db`. The same files as the Rust server: a TypeScript server opens
// what a Rust server wrote. The API is synchronous (bun:sqlite).

export * as conn from "./conn.ts";
export { isKind, StoreError, type StoreErrorDetail, type StoreErrorKind } from "./error.ts";
export * as migrate from "./migrate.ts";
export { BlobBytes } from "./project/blob_bytes.ts";
export { type Clock, ProjectDb } from "./project/index.ts";
export * as schema from "./schema/index.ts";
export { ServerDb } from "./server/index.ts";
export { copiesForTests } from "./template.ts";
export { looksLikeId, ulid } from "./ulid.ts";

/** A SHA-256 digest; the store only ever sees hashed secrets. */
export type Hash = Uint8Array;
