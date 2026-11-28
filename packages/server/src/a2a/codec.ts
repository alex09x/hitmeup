/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The A2A 1.0 JSON codec (what the Rust server took from the `a2a-lf` 0.4.2
// crate, its pinned codec): the protocol version, the JSON-RPC methods and
// error codes, and the messages, parts, tasks and requests the gateway reads
// and writes, with the same field-presence unions and enum strings. Parsing
// follows serde's rules for those types: unknown fields are ignored, a
// missing or mistyped required field is an error.

/** The A2A protocol version served. */
export const PROTOCOL_VERSION = "1.0";
/** The header naming the protocol version a client asks for. */
export const VERSION_HEADER = "A2A-Version";
/** The largest request the endpoint reads (its inline files included). */
export const BODY_MAX = 16 * 1024 * 1024;

/** Whether a client's requested protocol version is served: absent means the current one. */
export const versionSupported = (requested: string | null) =>
  requested === null || requested.trim() === PROTOCOL_VERSION;

export const errorCode = {
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
  INVALID_AGENT_RESPONSE: -32006,
  EXTENDED_CARD_NOT_CONFIGURED: -32007,
  EXTENSION_SUPPORT_REQUIRED: -32008,
  VERSION_NOT_SUPPORTED: -32009,
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export const methods = {
  SEND_MESSAGE: "SendMessage",
  GET_TASK: "GetTask",
  CANCEL_TASK: "CancelTask",
  streaming: ["SendStreamingMessage", "SubscribeToTask"],
  all: [
    "SendMessage",
    "SendStreamingMessage",
    "GetTask",
    "ListTasks",
    "CancelTask",
    "SubscribeToTask",
    "CreateTaskPushNotificationConfig",
    "GetTaskPushNotificationConfig",
    "ListTaskPushNotificationConfigs",
    "DeleteTaskPushNotificationConfig",
    "GetExtendedAgentCard",
  ],
} as const;

type Json = Record<string, unknown>;

export type Role = "user" | "agent" | "unspecified";

/** A part's content: one of text, raw bytes, a URL, or data. */
export type PartContent =
  | { kind: "text"; text: string }
  | { kind: "raw"; raw: Uint8Array }
  | { kind: "url"; url: string }
  | { kind: "data"; data: unknown };

export interface Part {
  content: PartContent;
  filename: string | null;
  media_type: string | null;
  metadata: Json | null;
}

export interface Message {
  message_id: string;
  context_id: string | null;
  task_id: string | null;
  role: Role;
  parts: Part[];
  metadata: Json | null;
  extensions: string[] | null;
  reference_task_ids: string[] | null;
}

export interface SendConfiguration {
  accepted_output_modes: string[] | null;
  push: boolean;
  history_length: number | null;
  return_immediately: boolean | null;
}

export interface SendMessageRequest {
  message: Message;
  configuration: SendConfiguration | null;
}

/** A refused shape: what serde would say. */
export class CodecError extends Error {}

const fail = (why: string): never => {
  throw new CodecError(why);
};

const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

/** An optional field: absent or null is null; otherwise `check` reads it. */
function opt<T>(v: Json, k: string, check: (x: unknown) => T): T | null {
  const x = v[k];
  return x === undefined || x === null ? null : check(x);
}

const str = (k: string) => (x: unknown) =>
  typeof x === "string" ? x : fail(`${k}: invalid type, expected a string`);
const strs = (k: string) => (x: unknown) =>
  Array.isArray(x) && x.every((s) => typeof s === "string")
    ? (x as string[])
    : fail(`${k}: expected a list of strings`);
const map = (k: string) => (x: unknown) => (isObj(x) ? x : fail(`${k}: expected a map`));
const i32 = (k: string) => (x: unknown) =>
  typeof x === "number" && Number.isInteger(x) && x >= -(2 ** 31) && x < 2 ** 31
    ? x
    : fail(`${k}: expected an i32`);
const bool = (k: string) => (x: unknown) =>
  typeof x === "boolean" ? x : fail(`${k}: expected a boolean`);

function role(x: unknown): Role {
  if (typeof x !== "string") return fail("role: invalid type, expected a string");
  if (x === "ROLE_USER") return "user";
  if (x === "ROLE_AGENT") return "agent";
  if (x === "ROLE_UNSPECIFIED" || x === "") return "unspecified";
  return fail(
    `role: unknown variant \`${x}\`, expected one of \`ROLE_USER\`, \`ROLE_AGENT\`, \`ROLE_UNSPECIFIED\``,
  );
}

/** Standard base64 with padding, strictly (the base64 crate's STANDARD engine). */
function unb64(s: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return fail("raw: invalid base64");
  const b = Buffer.from(s, "base64");
  if (b.toString("base64") !== s) return fail("raw: invalid base64 (non-canonical)");
  return new Uint8Array(b);
}

export function parsePart(x: unknown): Part {
  if (!isObj(x)) return fail("a part is a map");
  let content: PartContent;
  if (typeof x.text === "string") content = { kind: "text", text: x.text };
  else if (typeof x.raw === "string") content = { kind: "raw", raw: unb64(x.raw) };
  else if (typeof x.url === "string") content = { kind: "url", url: x.url };
  else if ("data" in x) content = { kind: "data", data: x.data };
  else return fail("Part must have one of: text, raw, url, data");
  return {
    content,
    filename: typeof x.filename === "string" ? x.filename : null,
    media_type: typeof x.mediaType === "string" ? x.mediaType : null,
    metadata: isObj(x.metadata) ? x.metadata : null,
  };
}

export function parseMessage(x: unknown): Message {
  if (!isObj(x)) return fail("message: expected a map");
  if (x.messageId === undefined) fail("missing field `messageId`");
  if (x.role === undefined) fail("missing field `role`");
  if (x.parts === undefined) fail("missing field `parts`");
  if (!Array.isArray(x.parts)) fail("parts: expected a list");
  return {
    message_id: str("messageId")(x.messageId),
    context_id: opt(x, "contextId", str("contextId")),
    task_id: opt(x, "taskId", str("taskId")),
    role: role(x.role),
    parts: (x.parts as unknown[]).map(parsePart),
    metadata: opt(x, "metadata", map("metadata")),
    extensions: opt(x, "extensions", strs("extensions")),
    reference_task_ids: opt(x, "referenceTaskIds", strs("referenceTaskIds")),
  };
}

export function parseSendMessage(x: unknown): SendMessageRequest {
  if (!isObj(x)) return fail("invalid type, expected struct SendMessageRequest");
  if (x.message === undefined) fail("missing field `message`");
  const message = parseMessage(x.message);
  const c = opt(x, "configuration", map("configuration"));
  let configuration: SendConfiguration | null = null;
  if (c !== null) {
    const push = c.taskPushNotificationConfig ?? c.pushNotificationConfig ?? null;
    if (push !== null && !(isObj(push) && typeof push.url === "string"))
      fail("taskPushNotificationConfig: missing field `url`");
    configuration = {
      accepted_output_modes: opt(c, "acceptedOutputModes", strs("acceptedOutputModes")),
      push: push !== null,
      history_length: opt(c, "historyLength", i32("historyLength")),
      return_immediately: opt(c, "returnImmediately", bool("returnImmediately")),
    };
  }
  opt(x, "metadata", map("metadata"));
  opt(x, "tenant", str("tenant"));
  return { message, configuration };
}

/** `GetTask` / `CancelTask` params: the task id and, for GetTask, the history bound. */
export function parseTaskRequest(x: unknown): { id: string; history_length: number | null } {
  if (!isObj(x)) return fail("invalid type, expected a map");
  if (x.id === undefined) fail("missing field `id`");
  opt(x, "tenant", str("tenant"));
  return { id: str("id")(x.id), history_length: opt(x, "historyLength", i32("historyLength")) };
}

/** A part as A2A JSON: its content field, then filename, mediaType, metadata (when not empty). */
export function partJson(p: Part): Json {
  const out: Json = {};
  if (p.content.kind === "text") out.text = p.content.text;
  else if (p.content.kind === "raw") out.raw = Buffer.from(p.content.raw).toString("base64");
  else if (p.content.kind === "url") out.url = p.content.url;
  else out.data = p.content.data;
  if (p.filename !== null) out.filename = p.filename;
  if (p.media_type !== null) out.mediaType = p.media_type;
  if (p.metadata !== null && Object.keys(p.metadata).length > 0) out.metadata = p.metadata;
  return out;
}

const roleText = (r: Role) => {
  if (r === "user") return "ROLE_USER";
  if (r === "agent") return "ROLE_AGENT";
  return "ROLE_UNSPECIFIED";
};

/** A message as A2A JSON. */
export function messageJson(m: Message): Json {
  const out: Json = { messageId: m.message_id };
  if (m.context_id !== null) out.contextId = m.context_id;
  if (m.task_id !== null) out.taskId = m.task_id;
  out.role = roleText(m.role);
  out.parts = m.parts.map(partJson);
  if (m.metadata !== null) out.metadata = m.metadata;
  if (m.extensions !== null) out.extensions = m.extensions;
  if (m.reference_task_ids !== null) out.referenceTaskIds = m.reference_task_ids;
  return out;
}

const STATES: Record<string, string> = {
  submitted: "TASK_STATE_SUBMITTED",
  working: "TASK_STATE_WORKING",
  completed: "TASK_STATE_COMPLETED",
  failed: "TASK_STATE_FAILED",
  canceled: "TASK_STATE_CANCELED",
  rejected: "TASK_STATE_REJECTED",
};

/** The A2A state of a stored task state. */
export const stateText = (s: string) => STATES[s] ?? "TASK_STATE_UNSPECIFIED";

/** A task as A2A JSON: id, contextId, status {state, message?}, history. */
export function taskJson(t: {
  id: string;
  context_id: string;
  state: string;
  reply: Message | null;
  history: Message[];
}): Json {
  const status: Json = { state: stateText(t.state) };
  if (t.reply !== null) status.message = messageJson(t.reply);
  return { id: t.id, contextId: t.context_id, status, history: t.history.map(messageJson) };
}
