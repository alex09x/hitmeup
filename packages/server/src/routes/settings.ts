/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The work settings (no Rust counterpart). The global defaults:
// `GET /v1/settings`, `PUT` and `DELETE /v1/settings/{key}` (the server's
// owner writes them). A project's effective values with their source:
// `GET /v1/projects/{p}/settings`, `PUT` and `DELETE
// /v1/projects/{p}/settings/{key}` (its owners and admins write them; a
// `DELETE` returns the row to the global value).

import { ApiError, settings } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { projectPause, setProjectPause } from "@hitmeup/store/src/project/pause.ts";
import {
  projectRows,
  resetProjectSetting,
  setProjectSetting,
} from "@hitmeup/store/src/project/settings.ts";
import {
  globalRows,
  isServerOwner,
  resetGlobalSetting,
  setGlobalSetting,
} from "@hitmeup/store/src/server/settings.ts";
import type { Context } from "hono";
import { caller } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { type AppState, now } from "../state.ts";
import { name } from "../work/view.ts";
import { inProjectAs } from "./reading.ts";

/** The setting named in the path; an unknown name is not found. */
function keyOf(c: Context): settings.Key {
  const k = c.req.param("key") ?? "";
  if (!settings.isKey(k)) throw ApiError.addressNotFound(`setting ${k}`);
  return k;
}

/** The value of the body for `key`, checked by the setting's schema. */
async function bodyValue(c: Context, key: settings.Key): Promise<unknown> {
  const req = await jsonBody(c, settings.SetRequest);
  const r = settings.check(key, req.value);
  if (!r.ok) throw invalid(r.why);
  return r.value;
}

/** A forbidden store write as the refusal `hint` explains. */
function refusing<T>(hint: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (isKind(e, "forbidden")) throw ApiError.scopeForbidden().withHint(hint);
    throw e;
  }
}

const OWNER_ONLY = "The server's owner sets the global defaults.";
const ADMINS_ONLY = "Project owners and admins set the project's settings.";

const globalView = (st: AppState, account: string) => ({
  items: globalRows(st.db),
  may_edit: isServerOwner(st.db, account),
});

/** `GET /v1/settings`: the global defaults. */
export function globals(c: Context, st: AppState): Response {
  return c.json(globalView(st, caller(c, st).account.id));
}

/** `PUT /v1/settings/{key}` `{value}`. */
export async function setGlobal(c: Context, st: AppState): Promise<Response> {
  const who = caller(c, st).account.id;
  const key = keyOf(c);
  if (!isServerOwner(st.db, who)) throw ApiError.scopeForbidden().withHint(OWNER_ONLY);
  const value = await bodyValue(c, key);
  refusing(OWNER_ONLY, () => setGlobalSetting(st.db, key, value, who, now(st)));
  return c.json(globalView(st, who));
}

/** `DELETE /v1/settings/{key}`: back to the built-in default. */
export function resetGlobal(c: Context, st: AppState): Response {
  const who = caller(c, st).account.id;
  const key = keyOf(c);
  refusing(OWNER_ONLY, () => resetGlobalSetting(st.db, key, who));
  return c.json(globalView(st, who));
}

const pauseView = (ip: InProject) => {
  const pause = projectPause(ip.db);
  return pause === null ? null : { ...pause, paused_by_name: name(ip.db, pause.paused_by) };
};

const projectView = (ip: InProject) => ({
  items: projectRows(ip.db),
  pause: pauseView(ip),
  may_edit: ip.me.kind === "human" && isAdmin(ip.me),
});

/** `GET /v1/projects/{p}/settings`: every effective value and its source. */
export function project(c: Context, st: AppState): Response {
  return c.json(projectView(inProjectAs(c, st)));
}

function scheduling(c: Context, st: AppState, paused: boolean): Response {
  const ip = inProjectAs(c, st);
  const pause = refusing(ADMINS_ONLY, () => setProjectPause(ip.db, ip.me.id, paused));
  notify(st.hub, ip.project.id);
  return c.json({ pause });
}

/** `POST /v1/projects/{p}/pause`. */
export const pauseProject = (c: Context, st: AppState) => scheduling(c, st, true);

/** `POST /v1/projects/{p}/resume`. */
export const resumeProject = (c: Context, st: AppState) => scheduling(c, st, false);

/** `PUT /v1/projects/{p}/settings/{key}` `{value}`: the project's override. */
export async function setProject(c: Context, st: AppState): Promise<Response> {
  const key = keyOf(c);
  const value = await bodyValue(c, key);
  const ip = inProjectAs(c, st);
  refusing(ADMINS_ONLY, () => setProjectSetting(ip.db, key, value, ip.me.id));
  notify(st.hub, ip.project.id);
  return c.json(projectView(ip));
}

/** `DELETE /v1/projects/{p}/settings/{key}`: the row takes the global value again. */
export function resetProject(c: Context, st: AppState): Response {
  const key = keyOf(c);
  const ip = inProjectAs(c, st);
  refusing(ADMINS_ONLY, () => resetProjectSetting(ip.db, key, ip.me.id));
  notify(st.hub, ip.project.id);
  return c.json(projectView(ip));
}
