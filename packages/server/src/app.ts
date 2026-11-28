/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Router assembly (hitmeup-server app.rs): the routes of API v1, the
// federation and A2A endpoints and the pages, on Hono. Every error leaves as
// the API's JSON error body.

import { Hono } from "hono";
import { errorResponse, toApi } from "./errors.ts";
import type { AppState } from "./state.ts";

/** The variables a handler finds on its context. */
export interface Env {
  Variables: { state: AppState };
}

/** The full HTTP router over `state`. */
export function router(state: AppState): Hono<Env> {
  const app = new Hono<Env>();
  app.use(async (c, next) => {
    c.set("state", state);
    await next();
  });
  app.get("/healthz", (c) => c.text("ok"));
  app.onError((e) => errorResponse(toApi(e)));
  // As axum answers a route it does not have: 404 with no body.
  app.notFound(() => new Response(null, { status: 404 }));
  return app;
}
