/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Open project databases, and the caller's place in a project
// (hitmeup-server projects.rs).

import { rmSync } from "node:fs";
import { join } from "node:path";
import { ApiError } from "@hitmeup/proto";
import { type ServerDb, StoreError } from "@hitmeup/store";
import {
  closeProject,
  createProject,
  openProject,
  type ProjectDb,
  setClock,
} from "@hitmeup/store/src/project/index.ts";
import { type Principal, principal } from "@hitmeup/store/src/project/principals.ts";
import { bindGlobals, type Globals } from "@hitmeup/store/src/project/settings.ts";
import { membership, type Project, project } from "@hitmeup/store/src/server/projects.ts";

/** Project databases under `<data_dir>/projects/<id>/project.db`, opened once and kept open. */
export interface Projects {
  root: string;
  open: Map<string, ProjectDb>;
  /** The server's clock, given to every database (what is visible now). */
  clock: () => number;
  /** The server's global work settings, given to every database. */
  globals: Globals;
  /** Projects not served until a restart repairs them, and why. */
  quarantined: Map<string, string>;
}

export const newProjects = (dataDir: string, clock: () => number, globals: Globals): Projects => ({
  root: join(dataDir, "projects"),
  open: new Map(),
  clock,
  globals,
  quarantined: new Map(),
});

/** What the server gives a database it opens: its clock and its global settings. */
function serve(ps: Projects, db: ProjectDb): void {
  setClock(db, ps.clock);
  bindGlobals(db, ps.globals);
}

/** Directory of a project. */
export const projectDir = (ps: Projects, id: string) => join(ps.root, id);
/** The project.db file of a project. */
export const projectPath = (ps: Projects, id: string) => join(projectDir(ps, id), "project.db");

/** Serve nothing of `id` (every request to it fails) because `why`; the other projects are not affected. */
export function quarantine(ps: Projects, id: string, why: string): void {
  ps.quarantined.set(id, why);
}

/** Create a new project database. */
export function createProjectDb(ps: Projects, id: string): ProjectDb {
  const db = createProject(projectPath(ps, id), id);
  serve(ps, db);
  ps.open.set(id, db);
  return db;
}

/**
 * The open database of a registered project. The first open checks that the
 * file belongs to `id`; a foreign file is refused and never cached.
 */
export function getProjectDb(ps: Projects, id: string): ProjectDb {
  const why = ps.quarantined.get(id);
  if (why !== undefined) {
    throw new StoreError({
      kind: "invalid",
      message: `project ${id} is not served until it is repaired: ${why}`,
    });
  }
  const known = ps.open.get(id);
  if (known !== undefined) return known;
  const db = openProject(projectPath(ps, id), id);
  serve(ps, db);
  ps.open.set(id, db);
  return db;
}

/** Close and delete a project that failed to register. */
export function discard(ps: Projects, id: string): void {
  const db = ps.open.get(id);
  ps.open.delete(id);
  if (db !== undefined) closeProject(db);
  rmSync(projectDir(ps, id), { recursive: true, force: true });
}

/** Close every open database (the server stops). */
export function closeAll(ps: Projects): void {
  for (const db of ps.open.values()) closeProject(db);
  ps.open.clear();
}

/** The caller inside one project. */
export interface InProject {
  project: Project;
  db: ProjectDb;
  me: Principal;
  /** An agent's session, when the caller is one. */
  session_id: string | null;
  /** A service token's scope, when the caller is one. */
  scope: string[] | null;
}

/** Whether `p` is a local principal (a person, an agent or a service). */
export const isLocal = (p: Principal) =>
  p.kind === "human" || p.kind === "agent" || p.kind === "service";

/** Whether `p` owns or administers its project. */
export const isAdmin = (p: Principal) => p.role === "owner" || p.role === "admin";

/** Resolve `{p}` for an account. Non-members get `address.not_found`, as for a project that does not exist. */
export function resolve(server: ServerDb, ps: Projects, accountId: string, p: string): InProject {
  const missing = () => ApiError.addressNotFound(`project ${p}`);
  const found = project(server, p);
  if (found === null) throw missing();
  const m = membership(server, accountId, found.id);
  if (m === null) throw missing();
  const db = getProjectDb(ps, found.id);
  const me = principal(db, m.principal_id);
  if (me === null || me.removed_at !== null) throw missing();
  return { project: found, db, me, session_id: null, scope: null };
}

/**
 * Like `resolve`, but "not a member any more" is null instead of an error,
 * for loops over memberships. Storage and other failures are still errors.
 */
export function resolveMember(
  server: ServerDb,
  ps: Projects,
  accountId: string,
  p: string,
): InProject | null {
  try {
    return resolve(server, ps, accountId, p);
  } catch (e) {
    if (e instanceof ApiError && e.code === "address.not_found") return null;
    throw e;
  }
}
