/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project with an owner, and the inputs of a worker team (hitmeup-store
// tests/worker_team/support.rs).

import { Database } from "bun:sqlite";
import { join } from "node:path";
import { ulid } from "@hitmeup/proto";
import { createAgent } from "../src/project/agents.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertPrincipal, type Principal } from "../src/project/principals.ts";
import {
  WORKER_ROLES,
  type WorkerRecipe,
  type WorkerTeamInput,
} from "../src/project/worker-team.ts";
import { tempDir } from "./support.ts";

export function human(id: string, account: string, role: string): Principal {
  return {
    id,
    name: id,
    kind: "human",
    account_id: account,
    role,
    audit: false,
    about: null,
    created_at: 1,
    paused_at: null,
    removed_at: null,
    roles: [],
  };
}

/** Project `P` with its owner (account `account`). */
export function teamDb(): ProjectDb {
  const db = createProject(join(tempDir(), "project.db"), "P");
  insertPrincipal(db, human("owner", "account", "owner"));
  return db;
}

export const recipes = (): WorkerRecipe[] =>
  WORKER_ROLES.map((role) => ({
    role,
    label: role,
    family: "codex",
    adopt: null,
    override_role: false,
  }));

export function input(recipes: readonly WorkerRecipe[]): WorkerTeamInput {
  return {
    owner_account: "account",
    actor: "owner",
    worker_id: "machine-1",
    public_key: new Uint8Array(32).fill(7),
    group_name: null,
    repo: "app",
    repo_url: "https://example.org/app.git",
    author: { name: "Test Owner", email: "owner@example.org" },
    base: "main",
    profile: "approved",
    profile_rev: null,
    checks: "[]",
    timeout_s: 60,
    rebind_template: false,
    recipes,
  };
}

/** A plain connection to the project's file, for what the API does not show. */
export function sql<T>(db: ProjectDb, f: (c: Database) => T): T {
  const c = new Database(db.path);
  try {
    return f(c);
  } finally {
    c.close();
  }
}

export const count = (db: ProjectDb, table: string) =>
  sql(db, (c) => c.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()?.n ?? 0);

/** A new agent `name` owned by account `owner`. */
export function agent(db: ProjectDb, name: string, owner: string): string {
  const id = ulid();
  createAgent(
    db,
    {
      id,
      name,
      kind: "agent",
      account_id: null,
      role: "member",
      audit: false,
      about: "original",
      created_at: 1,
      paused_at: null,
      removed_at: null,
      roles: ["original-role"],
    },
    owner,
    "owner",
    1,
  );
  return id;
}

export function session(
  db: ProjectDb,
  agent: string,
  device: string,
  id: string,
  token: number,
): void {
  sql(db, (c) =>
    c
      .query(
        "INSERT INTO sessions(id,agent_id,device_id,label,token_hash,generation,started_at,token_expires_at) VALUES (?1,?2,?3,'test',?4,1,1,999999)",
      )
      .run(id, agent, device, new Uint8Array(32).fill(token)),
  );
}
