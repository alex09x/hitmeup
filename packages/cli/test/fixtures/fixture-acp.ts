/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fixture ACP v1 agent over stdio, in the protocol's own JSON-RPC lines
// (crates/hmu/tests/fixtures/fixture-acp). Run it with bun. It offers a
// model, a thought level and a mode option unless FIXTURE_ACP_NO_OPTIONS is
// set. On a prompt it writes index.html in its session folder, reports a
// read, an edit and a command as tool calls, asks for one permission, and
// ends its turn. FIXTURE_ACP_LOG names a file for what the client said.
// FIXTURE_ACP_PROMPT_ERROR (a JSON object with message, code and data) makes
// session/prompt write over 64 KB of stderr lines like "[session/create]
// sessionId=s1 phase=register" and then answer with that JSON-RPC error and
// exit (stderr closes); with FIXTURE_ACP_KEEP_OPEN set it stays up instead.
// FIXTURE_ACP_HOLD (a shell command) is run with sh in the session folder
// after index.html is written, and the turn then never ends: the agent works,
// then holds. FIXTURE_ACP_TERM names a file that gets a line on each SIGTERM,
// which the fixture then ignores (only a KILL ends it). FIXTURE_ACP_PROMPT_FILE
// names a file that gets the whole prompt; FIXTURE_ACP_DO (a shell command) is
// run with sh in the session folder after index.html is written, and the turn
// goes on.

import { spawnSync } from "node:child_process";
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Json = Record<string, unknown>;

const termFile = process.env.FIXTURE_ACP_TERM;
if (termFile !== undefined) process.on("SIGTERM", () => appendFileSync(termFile, "TERM\n"));

const log = process.env.FIXTURE_ACP_LOG;
let cwd = ".";
const options = process.env.FIXTURE_ACP_NO_OPTIONS
  ? []
  : [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "sonnet", name: "Sonnet" },
          { value: "opus", name: "Opus" },
        ],
      },
      {
        id: "effort",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          {
            group: "levels",
            name: "Levels",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "ask",
        options: [
          { value: "ask", name: "Ask" },
          { value: "full", name: "Full access" },
        ],
      },
    ];

const send = (m: Json) => process.stdout.write(`${JSON.stringify(m)}\n`);
const update = (session: string, body: Json) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session, update: body } });
const note = (what: Json) => {
  if (log) appendFileSync(log, `${JSON.stringify(what)}\n`);
};

/** The lines of standard input, one at a time. */
async function* lines(): AsyncGenerator<string> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += dec.decode(chunk, { stream: true });
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      yield buf.slice(0, i);
      buf = buf.slice(i + 1);
    }
  }
  if (buf !== "") yield buf;
}

const input = lines();
for (let next = await input.next(); !next.done; next = await input.next()) {
  if (next.value.trim() === "") continue;
  const m = JSON.parse(next.value) as Json;
  const method = m.method;
  const id = m.id;
  const params = (m.params ?? {}) as Json;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
        agentInfo: { name: "fixture-acp", version: "1.2.3" },
      },
    });
  } else if (method === "session/new") {
    cwd = String(params.cwd);
    note({ cwd, meta: params._meta ?? null, entries: readdirSync(cwd).sort() });
    send({ jsonrpc: "2.0", id, result: { sessionId: "s1", configOptions: options } });
  } else if (method === "session/set_config_option") {
    note({ set: [params.configId, params.value] });
    send({ jsonrpc: "2.0", id, result: { configOptions: options } });
  } else if (method === "session/prompt") {
    // FIXTURE_ACP_PROMPT_ERROR: a JSON object {message, code, data}; the prompt
    // first writes over 64 KB of stderr debug lines, then answers with that
    // JSON-RPC error (a field left out is left out of the error).
    const failure = process.env.FIXTURE_ACP_PROMPT_ERROR;
    if (failure !== undefined) {
      let stderr = "";
      for (let i = 0; i < 1200; i++) stderr += `[session/create] sessionId=s${i} phase=register\n`;
      // The Runner may kill the adapter as soon as it receives the error.
      await new Promise<void>((done) => process.stderr.write(stderr, () => done()));
      send({ jsonrpc: "2.0", id, error: JSON.parse(failure) as Json });
      if (process.env.FIXTURE_ACP_KEEP_OPEN === undefined) process.exit(0);
      continue;
    }
    const prompt = String(((params.prompt as Json[])[0] as Json).text);
    note({ prompt_starts: prompt.slice(0, 40) });
    const page = join(cwd, "index.html");
    const text = (t: string) => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: t },
    });
    // FIXTURE_ACP_NOTIFY_EARLY / FIXTURE_ACP_NOTIFY: JSON arrays of {method, params}
    // notifications sent before the first update / after the last one.
    const notify = (name: string) => {
      for (const n of JSON.parse(process.env[name] ?? "[]") as Json[])
        send({ jsonrpc: "2.0", method: n.method, params: n.params });
    };
    notify("FIXTURE_ACP_NOTIFY_EARLY");
    update("s1", text("I will write "));
    update("s1", text("the page.\nThen check it."));
    update("s1", {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Read README.md",
      kind: "read",
      status: "pending",
      locations: [{ path: join(cwd, "README.md") }],
    });
    update("s1", { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    update("s1", {
      sessionUpdate: "tool_call",
      toolCallId: "t2",
      title: "Write index.html",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: page }],
    });
    writeFileSync(page, "<h1>web</h1>\n");
    update("s1", { sessionUpdate: "tool_call_update", toolCallId: "t2", status: "completed" });
    const promptFile = process.env.FIXTURE_ACP_PROMPT_FILE;
    if (promptFile !== undefined) writeFileSync(promptFile, prompt);
    const work = process.env.FIXTURE_ACP_DO;
    if (work !== undefined) spawnSync("sh", ["-c", work], { cwd, stdio: "ignore" });
    const hold = process.env.FIXTURE_ACP_HOLD;
    if (hold !== undefined) {
      // Its output never reaches the session's channel; what it starts stays in the group.
      spawnSync("sh", ["-c", hold], { cwd, stdio: "ignore" });
      await new Promise(() => setInterval(() => {}, 60_000));
    }
    update("s1", {
      sessionUpdate: "tool_call",
      toolCallId: "t3",
      title: "curl -H 'Authorization: Bearer abc123' https://example.com",
      kind: "execute",
      status: "pending",
    });
    send({
      jsonrpc: "2.0",
      id: "perm1",
      method: "session/request_permission",
      params: {
        sessionId: "s1",
        toolCall: { toolCallId: "t3", title: "rm -rf build" },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
      },
    });
    const answer = await input.next();
    note({ permission: answer.done ? null : ((JSON.parse(answer.value) as Json).result ?? null) });
    update("s1", { sessionUpdate: "tool_call_update", toolCallId: "t3", status: "failed" });
    update("s1", text("Wrote index.html."));
    // FIXTURE_ACP_LIMITS: the week as claude-agent-acp or codex-acp says it.
    const limits = process.env.FIXTURE_ACP_LIMITS;
    if (limits === "claude") {
      update("s1", {
        sessionUpdate: "usage_update",
        used: 100,
        size: 1000,
        _meta: {
          "_claude/rateLimit": {
            status: "allowed",
            rateLimitType: "seven_day",
            unifiedWindows: {
              seven_day: { utilization: 0.04, resetsAt: 1796234400, status: "allowed" },
            },
          },
        },
      });
    } else if (limits === "quota") {
      send({
        jsonrpc: "2.0",
        method: "_quota/update",
        params: {
          sessionId: "s1",
          updatedAt: "2026-11-27T00:09:25.841Z",
          pools: [
            {
              id: "codex",
              meters: [
                {
                  id: "primary",
                  usedPercent: 4,
                  window: "P7D",
                  resetsAt: "2026-12-03T20:30:37.000Z",
                },
              ],
            },
          ],
        },
      });
    }
    notify("FIXTURE_ACP_NOTIFY");
    // FIXTURE_ACP_USAGE: the session's usage as `usage_update` says it (the
    // context taken, its window, and the cost so far if known).
    const usage = process.env.FIXTURE_ACP_USAGE;
    if (usage === "cost") {
      update("s1", {
        sessionUpdate: "usage_update",
        used: 100,
        size: 1000,
        cost: { amount: 0.25, currency: "USD" },
      });
      update("s1", {
        sessionUpdate: "usage_update",
        used: 300,
        size: 1000,
        cost: { amount: 0.5, currency: "USD" },
      });
    } else if (usage === "tokens") {
      update("s1", { sessionUpdate: "usage_update", used: 300, size: 1000 });
    }
    // FIXTURE_ACP_STDERR: text written to stderr just before the turn ends
    // (the last line without a newline); the process then stays up, stderr
    // open. FIXTURE_ACP_PID_FILE names a file that gets the process id.
    const late = process.env.FIXTURE_ACP_STDERR;
    if (late !== undefined) process.stderr.write(late);
    const pidFile = process.env.FIXTURE_ACP_PID_FILE;
    if (pidFile !== undefined) writeFileSync(pidFile, String(process.pid));
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
}
