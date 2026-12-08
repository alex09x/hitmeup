/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `PUT /v1/projects/{p}/repos/{name}/link` `{github?, folder?, landing?}`
// (no Rust counterpart): a person who owns or administers the project binds
// an existing repository to a GitHub link and a working folder, and sets how
// accepted Tickets land, at any time. The binding keeps its name, URL and
// base, so the project, its Tickets, Runs and team stay as they are; the
// machine reads the new link on its next refresh. A field left out stays;
// `null` clears the link or the folder (a `null` mode is direct push).

import { ApiError, RepoLink } from "@hitmeup/proto";
import { workSetRepoLink } from "@hitmeup/store/src/project/work-repo-link.ts";
import { workRepo } from "@hitmeup/store/src/project/work-setup.ts";
import type { Context } from "hono";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { type AppState, now as stNow } from "../state.ts";
import { inProjectAs } from "./reading.ts";
import { admin, name } from "./work-setup.ts";

export async function setLink(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, RepoLink);
  const n = name(c.req.param("name") ?? "", "name");
  const ip = inProjectAs(c, st);
  admin(ip);
  const repo = workRepo(ip.db, n);
  if (repo === null) throw ApiError.addressNotFound(`repository ${n}`);
  const now = workSetRepoLink(ip.db, n, req, ip.me.id, stNow(st));
  notify(st.hub, ip.project.id);
  // The answer to a change names all three, even at their defaults.
  return c.json({ name: n, url: repo.url, base: repo.base, ...now });
}
