/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Projects and their members (hitmeup-server routes/projects.rs):
// `POST/GET /v1/projects`, `GET /v1/projects/{p}`,
// `GET/PATCH /v1/projects/{p}/members[/{id}]`.

import { ApiError, looksLikeId, parseName, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { setSetting, setting } from "@hitmeup/store/src/project/index.ts";
import {
  insertPrincipal,
  listPrincipals,
  type Principal,
  principal,
  principalByName,
  updateMember,
} from "@hitmeup/store/src/project/principals.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import {
  listMemberships,
  type Project,
  registerProject,
  replay,
} from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { z } from "zod";
import { accountCaller } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { internal, invalid } from "../errors.ts";
import { idemKey, opRecord, reply } from "../idem.ts";
import {
  createProjectDb,
  discard,
  type InProject,
  isLocal,
  resolve,
  resolveMember,
} from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { type AppState, now } from "../state.ts";

/** A project as the caller sees it. */
const view = (
  p: Project,
  displayName: string | null,
  me: Principal,
  description: string | null = null,
) => ({
  id: p.id,
  name: p.name,
  display_name: displayName ?? p.name,
  /** What the project is about, in a sentence or two; null when none was given. */
  description,
  created_at: rfc3339(p.created_at),
  /** The caller's role. */
  role: me.role,
  /** The caller's principal id in the project. */
  principal_id: me.id,
});

/** A member. */
export const principalView = (p: Principal) => ({
  id: p.id,
  name: p.name,
  kind: p.kind,
  role: p.role,
  roles: p.roles,
  about: p.about,
  created_at: rfc3339(p.created_at),
});

const CreateReq = z.object({
  /** Project name (address part, `[a-z0-9][a-z0-9_-]*`). */
  name: z.string(),
  display_name: z.string().nullable().default(null),
  /** A short description of what the project is about. */
  description: z.string().nullable().default(null),
});

/** The longest project description, in characters. */
const DESCRIPTION_MAX = 300;

const ENDPOINT = "POST /v1/projects";

/** `POST /v1/projects`: create a project; the caller becomes its owner with the audit right. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const who = accountCaller(c.req.raw.headers, st);
  const req = await jsonBody(c, CreateReq);
  const idem = idemKey(c.req.raw.headers, req);
  let name: string;
  try {
    name = parseName(req.name);
  } catch (e) {
    throw invalid(e instanceof Error ? e.message : String(e));
  }
  const display =
    req.display_name !== null && req.display_name.trim() !== "" ? req.display_name : null;
  if (display !== null && [...display].length > 64)
    throw invalid("`display_name` must be at most 64 characters.");
  const description = req.description?.trim() || null;
  if (description !== null && [...description].length > DESCRIPTION_MAX)
    throw invalid(`\`description\` must be at most ${DESCRIPTION_MAX} characters.`);
  const t = now(st);
  // A known replay answers before anything is created.
  if (idem !== null) {
    const r = replay(st.db, opRecord(idem, who.account_id, ENDPOINT, 0, "", t), t);
    if (r !== null) return reply(r.status, r.response);
  }
  const account = accountById(st.db, who.account_id);
  if (account === null) throw ApiError.authInvalid();
  const project: Project = { id: ulid(), name, created_at: t, state: "active" };
  const owner: Principal = {
    id: ulid(),
    name: account.username,
    kind: "human",
    account_id: account.id,
    role: "owner",
    audit: true,
    about: null,
    created_at: t,
    paused_at: null,
    removed_at: null,
    roles: [],
  };
  const body = JSON.stringify(view(project, display, owner, description));
  // project.db first: if the registry insert fails, the file is removed.
  const pdb = createProjectDb(st.projects, project.id);
  try {
    insertPrincipal(pdb, owner);
    if (display !== null) setSetting(pdb, "display_name", display);
    if (description !== null) setSetting(pdb, "description", description);
    const op = idem === null ? null : opRecord(idem, who.account_id, ENDPOINT, 200, body, t);
    const once = registerProject(
      st.db,
      project,
      { account_id: account.id, project_id: project.id, principal_id: owner.id },
      op,
    );
    if ("done" in once) return reply(200, body);
    // A concurrent request with the same key won the race.
    discard(st.projects, project.id);
    return reply(once.replayed.status, once.replayed.response);
  } catch (e) {
    discard(st.projects, project.id);
    throw e;
  }
}

/** `GET /v1/projects`: the projects the caller belongs to, by name; an archived one is not listed (nothing in it opens). */
export function list(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  const items = listMemberships(st.db, who.account_id).flatMap((m) => {
    const found = resolveMember(st.db, st.projects, who.account_id, m.project_id);
    if (found === null || found.project.state === "archived") return [];
    return [
      view(
        found.project,
        setting(found.db, "display_name"),
        found.me,
        setting(found.db, "description"),
      ),
    ];
  });
  items.sort((a, b) => (a.name < b.name ? -1 : Number(a.name > b.name)));
  return c.json({ items });
}

/** The caller of `c` resolved in project `{p}`. */
export function inProject(c: Context, st: AppState): InProject {
  const who = accountCaller(c.req.raw.headers, st);
  return resolve(st.db, st.projects, who.account_id, c.req.param("p") ?? "");
}

/** `GET /v1/projects/{p}`. */
export function get(c: Context, st: AppState): Response {
  const ip = inProject(c, st);
  return c.json(
    view(ip.project, setting(ip.db, "display_name"), ip.me, setting(ip.db, "description")),
  );
}

/** `GET /v1/projects/{p}/members`: active members of the project. */
export function members(c: Context, st: AppState): Response {
  const ip = inProject(c, st);
  return c.json({ items: listPrincipals(ip.db).map(principalView) });
}

const PatchMemberReq = z.object({
  /** New authorization role. */
  role: z.string().nullable().default(null),
  /** New functional roles (replaces the set). */
  roles: z.array(z.string()).nullable().default(null),
});

/** `PATCH /v1/projects/{p}/members/{id}`: a member's role or functional roles (only an owner grants or takes the owner role). */
export async function patchMember(c: Context, st: AppState): Promise<Response> {
  const who = accountCaller(c.req.raw.headers, st);
  const req = await jsonBody(c, PatchMemberReq);
  if (req.role !== null && !["owner", "admin", "member"].includes(req.role)) {
    throw invalid("`role` must be owner, admin or member.");
  }
  let roles: string[] | null = null;
  if (req.roles !== null) {
    try {
      roles = req.roles.map(parseName);
    } catch {
      throw invalid("each of `roles` must be a name (a-z, 0-9, `_`, `-`).");
    }
  }
  const id = c.req.param("id") ?? "";
  const ip = resolve(st.db, st.projects, who.account_id, c.req.param("p") ?? "");
  const target = findMember(ip, id);
  // Rights are checked against the current roles inside the write.
  try {
    updateMember(ip.db, ip.me.id, target.id, req.role, roles, now(st));
  } catch (e) {
    if (isKind(e, "forbidden")) {
      throw ApiError.scopeForbidden().withHint(
        "Owners and admins change roles; only an owner grants or removes the owner role.",
      );
    }
    if (isKind(e, "not_found")) throw ApiError.addressNotFound(id);
    throw e;
  }
  const fresh = principal(ip.db, target.id);
  if (fresh === null) throw internal("member vanished");
  return c.json(principalView(fresh));
}

/**
 * A member by id (an id-shaped key), or by name / `@name` / `@project/name`,
 * never both, so a name can't redirect an id. Members are local principals
 * only: a remote or A2A id is not found.
 */
export function findMember(ip: InProject, key: string): Principal {
  let found: Principal | null;
  if (looksLikeId(key)) {
    // Ids are stored upper-case; a ULID may be written in any case.
    const p = principal(ip.db, key.toUpperCase());
    found = p !== null && p.removed_at === null && isLocal(p) ? p : null;
  } else {
    let name = key.startsWith("@") ? key.slice(1) : key;
    const slash = name.indexOf("/");
    if (slash >= 0) {
      if (name.slice(0, slash).toLowerCase() !== ip.project.name.toLowerCase())
        throw ApiError.addressNotFound(key);
      name = name.slice(slash + 1);
    }
    found = principalByName(ip.db, name);
  }
  if (found === null) throw ApiError.addressNotFound(key);
  return found;
}
