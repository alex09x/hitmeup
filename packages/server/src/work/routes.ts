/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board's routes under `/v1` (hitmeup-server work/mod.rs routes and the
// routers it merges). The rest of the board's routes join here as they are
// ported.

import type { Context } from "hono";
import * as board from "../routes/work-board.ts";
import * as comments from "../routes/work-comments.ts";
import * as requests from "../routes/work-requests.ts";
import * as tickets from "../routes/work-tickets.ts";
import type { AppState } from "../state.ts";

type Handler = (c: Context, st: AppState) => Response | Promise<Response>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Register the board's routes with `on`. */
export function workRoutes(on: (method: Method, path: string, h: Handler) => void): void {
  const r = "/projects/:p/requests";
  on("POST", r, requests.create);
  on("GET", r, requests.list);
  on("GET", `${r}/:r`, requests.get);
  on("PUT", `${r}/:r/spec`, requests.spec);
  on("POST", `${r}/:r/move`, requests.moveTo);
  on("POST", `${r}/:r/tickets`, tickets.create);
  on("GET", `${r}/:r/tickets/:n`, tickets.get);
  on("PATCH", `${r}/:r/tickets/:n`, tickets.edit);
  on("POST", `${r}/:r/tickets/:n/move`, tickets.moveTo);
  on("GET", "/projects/:p/board", board.board);
  on("GET", "/projects/:p/waiting", board.waiting);
  on("POST", `${r}/:r/comment-retire`, comments.retire);
  for (const item of [`${r}/:r`, `${r}/:r/tickets/:n`]) {
    on("POST", `${item}/comment-return`, comments.returnWithComments);
    on("POST", `${item}/comments/:thread/settle`, comments.settle);
  }
}
