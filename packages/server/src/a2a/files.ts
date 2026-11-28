/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A task's files for the peer (hitmeup-server a2a/files.rs): every
// attachment of a task message is a file part whose URL is signed for ONE
// peer, agent, message and file, for URL_TTL_MS; it is NOT a bearer
// capability. `GET /a2a/{project}/{agent}/files/{message}/{sha256}` also
// needs the peer's live credential for this agent, the URL must be that
// peer's, the message one of its task with the agent, live and not deleted,
// and the file not expired.

import { createHmac } from "node:crypto";
import { ApiError } from "@hitmeup/proto";
import { a2aTaskOfMessage } from "@hitmeup/store/src/project/a2a-task-states.ts";
import { messageLive } from "@hitmeup/store/src/project/a2a-tasks.ts";
import { readyBlob } from "@hitmeup/store/src/project/blobs.ts";
import { settingOrInit } from "@hitmeup/store/src/project/index.ts";
import { attachments, message } from "@hitmeup/store/src/project/message-reads.ts";
import type { Context } from "hono";
import { serve } from "../blob-io.ts";
import { errorResponse, toApi } from "../errors.ts";
import { hash, hashEq, newSecret } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { bearerOf, type Call, call, recheck } from "./auth.ts";

/** How long a file URL serves. */
export const URL_TTL_MS = 10 * 60_000;

const urlKey = (c: Call) => settingOrInit(c.db, "a2a_url_key", newSecret);

function sig(
  key: string,
  project: string,
  agent: string,
  peer: string,
  msg: string,
  sha: string,
  exp: number,
): string {
  const text = `a2a-file\n${project}\n${agent}\n${peer}\n${msg}\n${sha}\n${exp}`;
  return createHmac("sha256", key).update(text).digest("hex");
}

/** Signs the file URLs of one answer: for the call's peer and `agent`, valid until now + URL_TTL_MS. */
export function signer(st: AppState, c: Call, agent: string, at: number) {
  const base = st.config.public_url.replace(/\/+$/, "");
  const key = urlKey(c);
  const exp = at + URL_TTL_MS;
  const peer = c.caller.peer_id;
  return (msg: string, sha: string) =>
    `${base}/a2a/${c.project.id}/${agent}/files/${msg}/${sha}?peer=${peer}&exp=${exp}&sig=${sig(key, c.project.id, agent, peer, msg, sha, exp)}`;
}

export type Signer = ReturnType<typeof signer>;

const gone = () => ApiError.addressNotFound("file");

/** `GET /a2a/{p}/{agent}/files/{message}/{sha}`. */
export function getFile(c: Context, st: AppState): Response {
  try {
    return serveFile(c, st);
  } catch (e) {
    return errorResponse(toApi(e));
  }
}

function serveFile(c: Context, st: AppState): Response {
  const p = c.req.param("p") ?? "";
  const agent = c.req.param("agent") ?? "";
  const msg = c.req.param("message") ?? "";
  const sha = c.req.param("sha") ?? "";
  const peer = c.req.query("peer");
  const exp = Number(c.req.query("exp"));
  const s = c.req.query("sig");
  // A query that is not one is axum's 400, as for a missing field.
  if (peer === undefined || s === undefined || !Number.isInteger(exp)) {
    return new Response("Failed to deserialize query string", { status: 400 });
  }
  const live = call(st, p, agent, bearerOf(c.req.raw.headers));
  // The URL: this peer's, unexpired, signed by this project.
  const t = now(st);
  const forbidden = () => ApiError.scopeForbidden().withHint("Use a fresh file URL from GetTask.");
  if (peer !== live.caller.peer_id || exp <= t || exp > t + URL_TTL_MS) throw forbidden();
  const want = sig(urlKey(live), live.project.id, agent, peer, msg, sha, exp);
  if (!hashEq(hash(want), hash(s))) throw forbidden();
  // The file: of a message of this peer's task with this agent, live; and the call still live now.
  recheck(st, live, agent);
  const task = a2aTaskOfMessage(live.db, msg);
  const ours = task !== null && task.peer_id === peer && task.agent_id === agent;
  const m = message(live.db, msg);
  const alive = m !== null && m.deleted_at === null && messageLive(live.db, msg, t);
  const file = attachments(live.db, msg).some((a) => a.sha256 === sha && a.expired_at === null);
  if (!(ours && alive && file)) throw gone();
  const blob = readyBlob(live.db, sha);
  if (blob === null) throw gone();
  const r = serve(live.db, blob, c.req.raw.headers, t);
  if (r === null) throw gone();
  return r;
}
