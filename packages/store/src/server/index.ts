/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `server.db`: one writer plus pooled readers (hitmeup-store server/mod.rs).

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { opened, read, type Store, store } from "../conn.ts";
import * as migrate from "../migrate.ts";
import { SERVER } from "../schema/index.ts";
import { seed } from "../template.ts";

export { schemaVersion } from "../conn.ts";

/** The `server.db` store. */
export type ServerDb = Store & { readonly kind: "server" };

/** Open (creating if needed) and migrate `server.db` at `path`. */
export function openServer(path: string): ServerDb {
  seed("server", path, SERVER, (c, p) => migrate.run(c, p, SERVER));
  return opened(path, (c) => {
    migrate.run(c, path, SERVER);
    initMeta(c);
    return { ...store(path, c), kind: "server" };
  });
}

/** Stable server id (ULID generated at creation). */
export function serverId(db: ServerDb): string {
  return read(
    db,
    (c) =>
      c.query<{ value: string }, []>("SELECT value FROM meta WHERE key='server_id'").get()?.value ??
      "",
  );
}

function initMeta(c: Database): void {
  const has = c.query("SELECT value FROM meta WHERE key='server_id'").get();
  if (has === null) {
    c.query(
      "INSERT OR IGNORE INTO meta(key,value) VALUES('server_id', ?1), ('created_at', ?2)",
    ).run(ulid(), String(Date.now()));
  }
}
