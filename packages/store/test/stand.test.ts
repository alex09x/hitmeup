/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The first proof of the port: the store opens the databases a Rust server
// wrote, reads them and writes to them. Run with HMU_STAND_DATA set to a
// copy of a server's data folder (server.db, projects/<id>/project.db);
// the test copies it again and never writes to that folder.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ProjectDb } from "../src/project/index.ts";
import { PROJECT, SERVER } from "../src/schema/index.ts";
import { ServerDb } from "../src/server/index.ts";
import { tempDir } from "./support.ts";

const source = process.env.HMU_STAND_DATA;
const latest = (m: readonly (readonly [number, string])[]) => m[m.length - 1]?.[0];

function checked(path: string): void {
  const c = new Database(path, { readonly: true });
  expect(c.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all()).toEqual([
    { integrity_check: "ok" },
  ]);
  expect(c.query("PRAGMA foreign_key_check").all()).toEqual([]);
  c.close();
}

test.skipIf(source === undefined)(
  "the store opens a Rust server's data, reads and writes it",
  () => {
    const data = join(tempDir(), "data");
    cpSync(source as string, data, { recursive: true });
    const server = ServerDb.open(join(data, "server.db"));
    expect(server.schemaVersion()).toBe(latest(SERVER) as number);
    const id = server.serverId();
    expect(id).toHaveLength(26);
    const counts = server.read((c) => ({
      accounts: c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM accounts").get()?.n ?? 0,
      projects: c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM projects").get()?.n ?? 0,
    }));
    expect(counts.accounts).toBeGreaterThan(0);
    server.write((c) =>
      c.query("INSERT INTO meta(key, value) VALUES('ts_proof', ?1)").run(String(Date.now())),
    );
    server.close();
    const projects = readdirSync(join(data, "projects")).filter((p) =>
      existsSync(join(data, "projects", p, "project.db")),
    );
    expect(projects.length).toBe(counts.projects);
    for (const p of projects) {
      const path = join(data, "projects", p, "project.db");
      const db = ProjectDb.openExpecting(path, p);
      expect(db.schemaVersion()).toBe(latest(PROJECT) as number);
      const seen = db.read((c) => ({
        principals:
          c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM principals").get()?.n ?? 0,
        events: c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events").get()?.n ?? 0,
      }));
      expect(seen.principals).toBeGreaterThan(0);
      db.setSetting("ts_proof", "written by the TypeScript store");
      console.log(`project ${p}: ${seen.principals} principals, ${seen.events} events`);
      db.close();
      const back = ProjectDb.openExpecting(path, p);
      expect(back.setting("ts_proof")).toBe("written by the TypeScript store");
      back.close();
      checked(path);
    }
    const again = ServerDb.open(join(data, "server.db"));
    expect(again.serverId()).toBe(id);
    expect(
      again.read((c) => c.query("SELECT value FROM meta WHERE key='ts_proof'").get()),
    ).not.toBeNull();
    again.close();
    checked(join(data, "server.db"));
    console.log(`server ${id}: ${counts.accounts} accounts, ${counts.projects} projects`);
  },
);
