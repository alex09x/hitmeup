/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The A2A codec on the wire (hitmeup-server tests/a2a_codec_gate.rs, which
// runs the official Rust client against a stub): the requests that client
// sends (ProtoJSON over JSON-RPC, protocol 1.0) decode, and what we encode
// is what it decodes back, field for field. There is no official client in
// TypeScript, so the client's wire forms are written out here.

import { expect, test } from "bun:test";
import {
  messageJson,
  parseMessage,
  parseSendMessage,
  parseTaskRequest,
  taskJson,
  versionSupported,
} from "../src/a2a/codec.ts";

// What the official client sends for SendMessage with a text part in a context.
const SENT = {
  message: {
    messageId: "6f1c0c7e-3c55-4a54-9d8e-0c3b7f0a7b11",
    contextId: "ctx-1",
    role: "ROLE_USER",
    parts: [{ text: "which branch?" }],
  },
};

test("the client's requests decode", () => {
  const r = parseSendMessage(SENT);
  expect([r.message.role, r.message.context_id, r.message.parts[0]?.content]).toEqual([
    "user",
    "ctx-1",
    { kind: "text", text: "which branch?" },
  ]);
  expect(r.configuration).toBeNull();
  const full = parseSendMessage({
    ...SENT,
    configuration: {
      acceptedOutputModes: ["text/plain"],
      historyLength: 2,
      returnImmediately: true,
    },
    metadata: {},
    tenant: "",
  });
  expect(full.configuration).toEqual({
    accepted_output_modes: ["text/plain"],
    push: false,
    history_length: 2,
    return_immediately: true,
  });
  expect(parseTaskRequest({ id: "task-1" })).toEqual({ id: "task-1", history_length: null });
  expect(parseTaskRequest({ id: "task-1", historyLength: 0 })).toEqual({
    id: "task-1",
    history_length: 0,
  });
});

test("what we encode decodes back, field for field", () => {
  const m = parseMessage({
    ...SENT.message,
    taskId: "task-1",
    parts: [
      { text: "see" },
      {
        raw: Buffer.from("bytes").toString("base64"),
        filename: "b.bin",
        mediaType: "application/octet-stream",
      },
      { url: "https://example.com/f.txt", filename: "f.txt" },
    ],
    metadata: { "hitmeup.hops": 1 },
  });
  const back = messageJson(m);
  expect(parseMessage(back)).toEqual(m);
  expect(back.parts).toEqual([
    { text: "see" },
    { raw: "Ynl0ZXM=", filename: "b.bin", mediaType: "application/octet-stream" },
    { url: "https://example.com/f.txt", filename: "f.txt" },
  ]);
  const reply = parseMessage({ messageId: "r-1", role: "ROLE_AGENT", parts: [{ text: "main" }] });
  const t = taskJson({
    id: "task-1",
    context_id: "ctx-1",
    state: "completed",
    reply,
    history: [m],
  });
  expect(t.status).toEqual({
    state: "TASK_STATE_COMPLETED",
    message: { messageId: "r-1", role: "ROLE_AGENT", parts: [{ text: "main" }] },
  });
  expect([t.id, t.contextId, (t.history as unknown[]).length]).toEqual(["task-1", "ctx-1", 1]);
});

test("bad shapes and foreign versions are refused", () => {
  expect(versionSupported(null)).toBe(true);
  expect(versionSupported("1.0")).toBe(true);
  expect(versionSupported("0.3")).toBe(false);
  const bad = [
    {},
    { message: { role: "ROLE_USER", parts: [] } },
    { message: { messageId: "m", role: "user", parts: [] } },
    { message: { messageId: "m", role: "ROLE_USER", parts: [{}] } },
    { message: { messageId: "m", role: "ROLE_USER", parts: [{ raw: "not base64!" }] } },
    { ...SENT, configuration: { historyLength: 1.5 } },
    { ...SENT, configuration: { taskPushNotificationConfig: {} } },
  ];
  for (const b of bad) expect(() => parseSendMessage(b)).toThrow();
  expect(() => parseTaskRequest({})).toThrow();
});
