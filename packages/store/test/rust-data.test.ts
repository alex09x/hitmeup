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
// wrote, reads them and writes to them. Run with HMU_RUST_DATA set to a
// copy of a Rust server's data folder (server.db, projects/<id>/project.db);
// the test copies it again and never writes to that folder. With
// HMU_TS_OUT set, the data as the TypeScript store left it is copied there,
// for the Rust store to open in its turn.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { close, read, schemaVersion, write } from "../src/conn.ts";
import { closeProject, openProject, setSetting, setting } from "../src/project/index.ts";
import { PROJECT, SERVER } from "../src/schema/index.ts";
import { openServer, serverId } from "../src/server/index.ts";
import { tempDir } from "./support.ts";

const source = process.env.HMU_RUST_DATA;
const out = process.env.HMU_TS_OUT;
const latest = (m: readonly (readonly [number, string])[]) => m[m.length - 1]?.[0];
const count = (c: Database, table: string) =>
  c.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0;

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
    const server = openServer(join(data, "server.db"));
    expect(schemaVersion(server)).toBe(latest(SERVER) as number);
    const id = serverId(server);
    expect(id).toHaveLength(26);
    const counts = read(server, (c) => ({
      accounts: count(c, "accounts"),
      projects: count(c, "projects"),
    }));
    expect(counts.accounts).toBeGreaterThan(0);
    write(server, (c) =>
      c.query("INSERT INTO meta(key, value) VALUES('ts_proof', ?1)").run(String(Date.now())),
    );
    close(server);
    const projects = readdirSync(join(data, "projects")).filter((p) =>
      existsSync(join(data, "projects", p, "project.db")),
    );
    expect(projects.length).toBe(counts.projects);
    for (const p of projects) {
      const path = join(data, "projects", p, "project.db");
      const db = openProject(path, p);
      expect(schemaVersion(db)).toBe(latest(PROJECT) as number);
      const seen = read(db, (c) => ({
        principals: count(c, "principals"),
        events: count(c, "events"),
      }));
      expect(seen.principals).toBeGreaterThan(0);
      setSetting(db, "ts_proof", "written by the TypeScript store");
      console.log(`project ${p}: ${seen.principals} principals, ${seen.events} events`);
      closeProject(db);
      const back = openProject(path, p);
      expect(setting(back, "ts_proof")).toBe("written by the TypeScript store");
      closeProject(back);
      checked(path);
    }
    const again = openServer(join(data, "server.db"));
    expect(serverId(again)).toBe(id);
    expect(
      read(again, (c) => c.query("SELECT value FROM meta WHERE key='ts_proof'").get()),
    ).not.toBeNull();
    close(again);
    checked(join(data, "server.db"));
    if (out !== undefined) cpSync(data, out, { recursive: true });
    console.log(`server ${id}: ${counts.accounts} accounts, ${counts.projects} projects`);
  },
);
