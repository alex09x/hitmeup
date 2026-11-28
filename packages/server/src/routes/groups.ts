/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups (hitmeup-server routes/groups.rs): `POST/GET
// /v1/projects/{p}/groups`, `GET …/groups/{g}`; the members' routes are in
// group-members.ts.

import { ApiError, parseName, ulid } from "@hitmeup/proto";
import { agentOwner } from "@hitmeup/store/src/project/agents.ts";
import { replicaDirectory } from "@hitmeup/store/src/project/group-directory.ts";
import {
  createGroup,
  type Group,
  group,
  groupByName,
  groupMembers,
  listGroups,
} from "@hitmeup/store/src/project/groups.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import {
  listPrincipals,
  type Principal,
  principal,
  principalByAccount,
} from "@hitmeup/store/src/project/principals.ts";
import { shownName } from "@hitmeup/store/src/project/remote-names.ts";
import { admission } from "@hitmeup/store/src/project/replica-admission.ts";
import type { Context } from "hono";
import { z } from "zod";
import { actor, resolveActor } from "../actor.ts";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { idemKey, opRecord, reply } from "../idem.ts";
import { ownerRoleIn } from "../messaging/rights.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { findMember, inProject } from "./projects.ts";

/** The name of the built-in group of every member. */
export const ALL = "all";

/** A group member as listed. */
interface MemberView {
  id: string;
  name: string;
  role: string;
  joined_at: string;
  /** An agent whose owner has no seat here: it gets nothing from the group (shown only when true). */
  owner_lacks_rights?: true;
  /** In the replica of a from_join group: `pending` or `fenced` (shown only when set). */
  admission?: string;
}

/** A group with its active members, in the Rust field order. */
interface GroupView {
  id: string;
  name: string;
  history: string;
  pins: string;
  created_by: string;
  created_at: string;
  /** The virtual `#all` (id = the project id): every active member, no membership rows. */
  builtin: boolean;
  members: MemberView[];
  /** A replica of another project's group: the owner's directory of its seats. */
  directory?: unknown;
}

function allView(ip: InProject): GroupView {
  return {
    id: ip.project.id,
    name: ALL,
    history: "all",
    pins: "admins",
    created_by: "",
    created_at: rfc3339(ip.project.created_at),
    builtin: true,
    members: listPrincipals(ip.db).map((p) => ({
      id: p.id,
      name: p.name,
      role: "member",
      joined_at: rfc3339(p.created_at),
    })),
  };
}

function isAll(ip: InProject, g: string): boolean {
  const key = g.startsWith("#") ? g.slice(1) : g;
  return (
    key === ALL ||
    key === "*" ||
    (!g.startsWith("#") && key.toUpperCase() === ip.project.id.toUpperCase())
  );
}

/** A group with its members, as the API shows it. */
export function view(db: ProjectDb, g: Group): GroupView {
  const members = groupMembers(db, g.id).map((m): MemberView => {
    const p = principal(db, m.principal_id);
    const v: MemberView = {
      id: m.principal_id,
      name: p === null ? "" : shownName(db, p),
      role: m.role,
      joined_at: rfc3339(m.joined_at),
    };
    if (p !== null && p.kind !== "human" && ownerRoleIn(db, p, g.id) === null)
      v.owner_lacks_rights = true;
    const a = admission(db, g.id, m.principal_id);
    if (a !== null) v.admission = a;
    return v;
  });
  const out: GroupView = {
    id: g.id,
    name: g.name,
    history: g.history,
    pins: g.pins,
    created_by: g.created_by,
    created_at: rfc3339(g.created_at),
    builtin: false,
    members,
  };
  const dir = replicaDirectory(db, g.id);
  if (dir !== null) {
    try {
      out.directory = JSON.parse(dir);
    } catch {}
  }
  return out;
}

/** `#name` is always a name; a bare key is an id when id-shaped, else a name. */
export function findGroup(ip: InProject, g: string): Group {
  const found = g.startsWith("#") ? groupByName(ip.db, g.slice(1)) : group(ip.db, g);
  if (found === null || found.archived_at !== null) throw ApiError.addressNotFound(g);
  return found;
}

export function checkRole(role: string): asserts role is "admin" | "member" | "reader" | "sponsor" {
  if (!["admin", "member", "reader", "sponsor"].includes(role)) {
    throw invalid("`role` must be admin, member, reader or sponsor.");
  }
}

/**
 * An agent or service joins a group only where its owner has the rights it
 * needs: any seat for a reader; admin, member or sponsor otherwise
 * (`ownerRole`: the owner's role in the group, as it will be).
 */
export function checkAdmission(p: Principal, role: string, ownerRole: string | null): void {
  if (p.kind === "human") return;
  if (role === "sponsor") {
    throw invalid(
      "A sponsor is a person who vouches for their agents; agents join as admin, member or reader.",
    );
  }
  const ok =
    role === "reader"
      ? ownerRole !== null
      : ["admin", "member", "sponsor"].includes(ownerRole ?? "");
  if (!ok) {
    throw new ApiError(
      "scope.owner_lacks_rights",
      `@${p.name}'s owner has no rights in this group.`,
    ).withHint("Add the owner as a member, or as a sponsor of the group, first.");
  }
}

/** Whether the caller may manage the group's members: a project owner or admin, or an admin of the group. */
export const canManage = (ip: InProject, g: Group) =>
  isAdmin(ip.me) ||
  groupMembers(ip.db, g.id).some((m) => m.principal_id === ip.me.id && m.role === "admin");

const CreateReq = z.object({
  name: z.string(),
  /** `all` (default) or `from_join`. */
  history: z.string().nullable().default(null),
  /** Who may pin: `members` (default) or `admins`. */
  pins: z.string().nullable().default(null),
  /** First members (`@name`, name or id); they join as `member`. */
  members: z.array(z.string()).default(() => []),
});

/** `POST /v1/projects/{p}/groups`: create a group; the creator is its admin. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, CreateReq);
  const idem = idemKey(c.req.raw.headers, req);
  let name: string;
  try {
    name = parseName(req.name.startsWith("#") ? req.name.slice(1) : req.name);
  } catch (e) {
    throw invalid(e instanceof Error ? e.message : String(e));
  }
  const history = req.history ?? "all";
  const pins = req.pins ?? "members";
  if ((history !== "all" && history !== "from_join") || (pins !== "members" && pins !== "admins")) {
    throw invalid("`history` is all|from_join; `pins` is members|admins.");
  }
  const t = now(st);
  const ip = inProject(c, st);
  if (name === ALL) {
    throw new ApiError("name.taken", '"all" is the built-in group of every member.').withHint(
      "Choose another name.",
    );
  }
  const members: [string, "admin" | "member"][] = [[ip.me.id, "admin"]];
  const found: Principal[] = [];
  for (const m of req.members) {
    const p = findMember(ip, m);
    if (!members.some(([id]) => id === p.id)) {
      members.push([p.id, "member"]);
      found.push(p);
    }
  }
  // Agents need their owner among the first members.
  for (const p of found.filter((x) => x.kind !== "human")) {
    const o = agentOwner(ip.db, p.id);
    const owner = o === null ? null : principalByAccount(ip.db, o.owner_account_id);
    const ownerRole =
      owner === null ? null : (members.find(([id]) => id === owner.id)?.[1] ?? null);
    checkAdmission(p, "member", ownerRole);
  }
  const g: Group = {
    id: ulid(),
    name,
    history,
    pins,
    created_by: ip.me.id,
    created_at: t,
    archived_at: null,
  };
  // The reply is built before the write so the store can keep it with the Idempotency-Key record.
  const planned: GroupView = {
    id: g.id,
    name: g.name,
    history: g.history,
    pins: g.pins,
    created_by: g.created_by,
    created_at: rfc3339(g.created_at),
    builtin: false,
    members: members.map(([pid, role]) => ({
      id: pid,
      name: principal(ip.db, pid)?.name ?? "",
      role,
      joined_at: rfc3339(t),
    })),
  };
  const body = JSON.stringify(planned);
  const endpoint = `POST /v1/projects/${ip.project.id}/groups`;
  const op = idem === null ? null : opRecord(idem, ip.me.id, endpoint, 200, body, t);
  const once = createGroup(ip.db, g, members, op);
  return "done" in once ? reply(200, body) : reply(once.replayed.status, once.replayed.response);
}

/** `GET /v1/projects/{p}/groups`: the groups of the project, `#all` first, then by name. */
export function list(c: Context, st: AppState): Response {
  const ip = resolveActor(st, actor(c.req.raw.headers, st), c.req.param("p") ?? "");
  return c.json({ items: [allView(ip), ...listGroups(ip.db).map((g) => view(ip.db, g))] });
}

/** `GET /v1/projects/{p}/groups/{g}` (`{g}` is an id, a name or `#name`). */
export function get(c: Context, st: AppState): Response {
  const ip = resolveActor(st, actor(c.req.raw.headers, st), c.req.param("p") ?? "");
  const g = c.req.param("g") ?? "";
  return c.json(isAll(ip, g) ? allView(ip) : view(ip.db, findGroup(ip, g)));
}
