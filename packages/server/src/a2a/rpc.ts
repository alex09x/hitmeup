/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /a2a/{project}/{agent}` (hitmeup-server a2a/rpc.rs and tasks.rs):
// the A2A JSON-RPC endpoint of one exposed agent. Protocol 1.0 only
// (`A2A-Version`); JSON-RPC 2.0 requests only (not JSON: parse error; not a
// request: invalid request, nothing done). The peer's credential is checked
// for this very agent on every call, again before the work and before a
// payload is handed out; a refused credential is HTTP 401, a server fault a
// server error. SendMessage waits for its task unless told otherwise;
// GetTask reads it; CancelTask cancels it while none of its requests was
// handed to the agent. Streaming is not served.

import { cancelA2aTask } from "@hitmeup/store/src/project/a2a-task-states.ts";
import { a2aTask, terminal } from "@hitmeup/store/src/project/a2a-tasks.ts";
import type { Context } from "hono";
import { bodyBytes } from "../body.ts";
import { notify, subscribe } from "../hub.ts";
import { type AppState, now } from "../state.ts";
import { bearerOf, type Call, call, isRefusal, recheck } from "./auth.ts";
import {
  BODY_MAX,
  CodecError,
  errorCode,
  methods,
  PROTOCOL_VERSION,
  parseTaskRequest,
  VERSION_HEADER,
  versionSupported,
} from "./codec.ts";
import { signer } from "./files.ts";
import { storeFiles } from "./parts.ts";
import { renderTask } from "./render.ts";
import { internal, invalid, RpcError } from "./rpc-error.ts";
import { commit, prepare, type Sent } from "./send.ts";

/** The longest a send waits for its task to finish (by the server's clock). */
const WAIT_MAX_MS = 3_600_000;
/** How often a waiting send looks at the clock without other news. */
const WAIT_TICK_MS = 1000;

type Id = string | number | null;

function answer(id: Id, r: { ok: unknown } | { err: RpcError }): Response {
  if ("ok" in r) return Response.json({ jsonrpc: "2.0", id, result: r.ok });
  const e = r.err;
  const error: Record<string, unknown> = { code: e.code, message: e.message };
  if (e.data !== null) error.data = e.data;
  return Response.json({ jsonrpc: "2.0", id, error }, { status: e.status });
}

/** A JSON-RPC id as serde reads it: a string, an integer, or null (anything else: none). */
function idOf(v: unknown): Id | undefined {
  if (v === null || typeof v === "string") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  return undefined;
}

/** A JSON-RPC 2.0 request (with an id), or the id of the invalid request answer. */
function request(v: unknown): { id: Id; method: string; params: unknown } | { bad: Id } {
  const o = (v !== null && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<
    string,
    unknown
  >;
  const id = idOf(o.id) ?? null;
  const p = o.params;
  const shaped =
    o.jsonrpc === "2.0" &&
    typeof o.method === "string" &&
    "id" in o &&
    (typeof o.id === "string" || typeof o.id === "number" || o.id === null) &&
    (p === undefined || (p !== null && typeof p === "object"));
  if (!shaped || idOf(o.id) === undefined) return { bad: id };
  return { id, method: o.method as string, params: p ?? null };
}

/** `f` after the call's liveness is checked again; a refused credential is unauthenticated. */
function live<T>(st: AppState, c: Call, agent: string, f: () => T): T {
  try {
    recheck(st, c, agent);
  } catch (e) {
    if (isRefusal(e)) throw RpcError.unauthenticated();
    throw internal(e);
  }
  return f();
}

/** The task of the call's peer with `agent`, rendered now. */
function show(st: AppState, c: Call, agent: string, id: string, history: number | null) {
  const t = a2aTask(c.db, c.caller.peer_id, agent, id);
  if (t === null) throw new RpcError(errorCode.TASK_NOT_FOUND, `no task ${id}`);
  const at = now(st);
  return renderTask(c.db, t, history, signer(st, c, agent, at), at);
}

/** Wait until task `taskId` is finished; at the cap (by the server's clock) or when the server stops, a retryable error. */
async function finished(st: AppState, c: Call, agent: string, taskId: string): Promise<void> {
  const deadline = now(st) + WAIT_MAX_MS;
  for (;;) {
    // A stopping server may have closed the project's file: no read after it.
    if (st.stopping) throw RpcError.unfinished(taskId);
    const done = live(st, c, agent, () => {
      const t = a2aTask(c.db, c.caller.peer_id, agent, taskId);
      return t === null || terminal(t.state);
    });
    if (done) return;
    if (now(st) >= deadline) throw RpcError.unfinished(taskId);
    // Until this project changes (or credentials do), or the tick: then look again.
    await new Promise<void>((wake) => {
      const timer = setTimeout(() => stop(), WAIT_TICK_MS);
      const unsub = subscribe(st.hub, (pid) => {
        if (pid === "" || pid === c.db.projectId) stop();
      });
      function stop() {
        clearTimeout(timer);
        unsub();
        wake();
      }
    });
  }
}

async function sendMessage(
  st: AppState,
  c: Call,
  agent: string,
  params: unknown,
): Promise<unknown> {
  const prepared = live(st, c, agent, () => prepare(st, c, agent, params));
  let sent: Sent;
  if ("earlier" in prepared) sent = prepared.earlier;
  else {
    // Its files first (fetched, stored as the peer's), then the send, which checks the call again.
    const files = await storeFiles(st, c, prepared.fresh.files);
    sent = live(st, c, agent, () => commit(st, c, agent, prepared.fresh, files));
  }
  if (sent.wait) await finished(st, c, agent, sent.task_id);
  return live(st, c, agent, () => {
    try {
      return { task: show(st, c, agent, sent.task_id, sent.history) };
    } catch (e) {
      if (e instanceof RpcError && e.code === errorCode.TASK_NOT_FOUND) {
        throw new RpcError(errorCode.TASK_NOT_FOUND, "the task is gone");
      }
      throw e;
    }
  });
}

function taskParams(params: unknown) {
  try {
    return parseTaskRequest(params);
  } catch (e) {
    if (e instanceof CodecError) throw invalid(`params: ${e.message}`);
    throw e;
  }
}

/** Method `method` of a live call. */
function dispatch(st: AppState, c: Call, agent: string, method: string, params: unknown): unknown {
  if (method === methods.GET_TASK) {
    const req = taskParams(params);
    if (req.history_length !== null && req.history_length < 0)
      throw invalid("historyLength is 0 or more");
    return show(st, c, agent, req.id, req.history_length);
  }
  if (method === methods.CANCEL_TASK) {
    const req = taskParams(params);
    const done = cancelA2aTask(c.db, c.caller.peer_id, agent, req.id, now(st));
    if ("canceled" in done) {
      notify(st.hub, c.db.projectId);
      return show(st, c, agent, req.id, null);
    }
    if ("not_found" in done) throw new RpcError(errorCode.TASK_NOT_FOUND, `no task ${req.id}`);
    throw new RpcError(errorCode.TASK_NOT_CANCELABLE, done.not_cancelable);
  }
  if ((methods.streaming as readonly string[]).includes(method)) {
    throw new RpcError(errorCode.UNSUPPORTED_OPERATION, `${method}: streaming is not served`);
  }
  if ((methods.all as readonly string[]).includes(method)) {
    throw new RpcError(errorCode.UNSUPPORTED_OPERATION, `${method} is not served`);
  }
  throw new RpcError(errorCode.METHOD_NOT_FOUND, `no method ${method}`);
}

/** `POST /a2a/{p}/{agent}`. */
export async function rpc(c: Context, st: AppState): Promise<Response> {
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(await bodyBytes(c, BODY_MAX)).toString("utf8"));
  } catch {
    return answer(null, { err: new RpcError(errorCode.PARSE_ERROR, "not JSON") });
  }
  const req = request(v);
  if ("bad" in req) {
    return answer(req.bad, {
      err: new RpcError(errorCode.INVALID_REQUEST, "not a JSON-RPC 2.0 request with an id"),
    });
  }
  if (!versionSupported(c.req.header(VERSION_HEADER) ?? null)) {
    return answer(req.id, {
      err: new RpcError(errorCode.VERSION_NOT_SUPPORTED, `only A2A ${PROTOCOL_VERSION}`),
    });
  }
  const agent = c.req.param("agent") ?? "";
  let live_: Call;
  try {
    live_ = call(st, c.req.param("p") ?? "", agent, bearerOf(c.req.raw.headers));
  } catch (e) {
    if (isRefusal(e)) return answer(req.id, { err: RpcError.unauthenticated() });
    console.error("A2A credential check failed:", e);
    return answer(req.id, { err: RpcError.fault() });
  }
  try {
    const result =
      req.method === methods.SEND_MESSAGE
        ? await sendMessage(st, live_, agent, req.params)
        : live(st, live_, agent, () => dispatch(st, live_, agent, req.method, req.params));
    return answer(req.id, { ok: result });
  } catch (e) {
    if (e instanceof RpcError) return answer(req.id, { err: e });
    return answer(req.id, { err: internal(e) });
  }
}
