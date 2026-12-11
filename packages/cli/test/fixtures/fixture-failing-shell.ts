/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fixture agent that runs failing shell commands and reports them in the
// event format its first argument names. Run it with bun. It runs `faketool`
// (from PATH) once for each mode in FIXTURE_SHELL_MODES (comma separated),
// reports each run as a failed command, writes FIXTURE_SHELL_VERDICT into
// $HMU_RUN_VERDICT and ends. The formats, as the real programs send them:
//   claude    Claude Code's `--output-format stream-json` lines
//   codex     Codex's `exec --json` lines
//   content   ACP, as Claude's adapter: the result is a fenced content block
//   terminal  ACP, as Codex's adapter: the output is the terminal's, in
//             pieces in `_meta.terminal_output_delta`, the exit code in
//             `_meta.terminal_exit`, and the failure comes after the output
//   raw       ACP: a raw output string while the command runs, then the failure
//   streams   ACP: a raw output object with a field for each stream, then the failure

import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { denyNetwork } from "./os-sandbox.ts";

type Json = Record<string, unknown>;

const shape = process.argv[2] ?? "";
const modes = (process.env.FIXTURE_SHELL_MODES ?? "").split(",").filter(Boolean);
const FENCE = "`".repeat(3);

const send = (m: Json) => process.stdout.write(`${JSON.stringify(m)}\n`);
const both = (...parts: string[]) => parts.filter((p) => p !== "").join("\n");

// An ACP agent whose sandbox is its session mode, as an adapter's is.
// FIXTURE_ACP_MODES (comma separated) are the modes it offers, its default
// the first. In any mode but FIXTURE_ACP_OPEN its shell commands run under a
// network restriction of the operating system (as an adapter's sandbox does).
// FIXTURE_ACP_LOG names a file that gets each request it receives, a JSON line.
const offered = (process.env.FIXTURE_ACP_MODES ?? "").split(",").filter(Boolean);
let sandbox = offered[0];

function modeOptions(): Json[] {
  if (offered.length === 0) return [];
  const options = offered.map((value) => ({ value, name: value }));
  return [{ id: "mode", category: "mode", currentValue: sandbox, options }];
}

function run(mode: string) {
  const own = ["faketool", mode];
  const closed = offered.length > 0 && sandbox !== process.env.FIXTURE_ACP_OPEN;
  const [program, ...args] = (closed ? denyNetwork(own) : undefined) ?? own;
  const r = spawnSync(program as string, args, { cwd: process.cwd(), encoding: "utf8" });
  return { command: `faketool ${mode}`, out: r.stdout, err: r.stderr, code: r.status ?? 1 };
}

function verdict(): void {
  const to = process.env.HMU_RUN_VERDICT;
  if (to) writeFileSync(to, process.env.FIXTURE_SHELL_VERDICT ?? "");
}

function claude(): void {
  for (const [i, mode] of modes.entries()) {
    const r = run(mode);
    const use = { type: "tool_use", id: `c${i}`, name: "Bash", input: { command: r.command } };
    send({ type: "assistant", message: { content: [use] } });
    const content = both(`Exit code ${r.code}`, r.out.trimEnd(), r.err.trimEnd());
    const result = { type: "tool_result", tool_use_id: `c${i}`, is_error: true, content };
    send({ type: "user", message: { content: [result] } });
  }
}

function codex(): void {
  for (const [i, mode] of modes.entries()) {
    const r = run(mode);
    const item = { id: `i${i}`, type: "command_execution", command: r.command };
    const started = { ...item, aggregated_output: "", exit_code: null, status: "in_progress" };
    send({ type: "item.started", item: started });
    const ended = {
      ...item,
      aggregated_output: r.out + r.err,
      exit_code: r.code,
      status: "failed",
    };
    send({ type: "item.completed", item: ended });
  }
}

/** One failed command as an ACP agent of `shape` reports it. */
function acpCall(i: number, mode: string): void {
  const r = run(mode);
  const id = `t${i}`;
  const update = (body: Json) =>
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "S1", update: body } });
  const call = (body: Json) =>
    update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      kind: "execute",
      title: r.command,
      ...body,
    });
  const change = (body: Json) =>
    update({ sessionUpdate: "tool_call_update", toolCallId: id, ...body });
  const said = r.out + r.err;
  if (shape === "content") {
    call({ status: "pending", rawInput: { command: r.command } });
    const text = `${FENCE}\n${both(`Exit code ${r.code}`, said.trimEnd())}\n${FENCE}`;
    change({ status: "failed", content: [{ type: "content", content: { type: "text", text } }] });
  } else if (shape === "terminal") {
    call({
      status: "in_progress",
      rawInput: { command: r.command, cwd: process.cwd() },
      content: [{ type: "terminal", terminalId: id }],
      _meta: { terminal_info: { cwd: process.cwd(), terminal_id: id } },
    });
    for (let at = 0; at < said.length; at += 500) {
      const data = said.slice(at, at + 500);
      change({ _meta: { terminal_output_delta: { data, terminal_id: id } } });
    }
    const ended = { exit_code: r.code, signal: null, terminal_id: id };
    change({ status: "failed", _meta: { terminal_exit: ended } });
  } else if (shape === "raw") {
    call({ status: "pending" });
    if (said !== "") change({ status: "in_progress", rawOutput: said });
    change({ status: "failed" });
  } else {
    call({ status: "pending" });
    change({ rawOutput: { stdout: r.out, stderr: r.err, exit_code: r.code } });
    change({ status: "failed" });
  }
}

function acp(): void {
  let buf = "";
  process.stdin.on("data", (b: Buffer) => {
    buf += b.toString("utf8");
    let i = buf.indexOf("\n");
    while (i >= 0) {
      const m = JSON.parse(buf.slice(0, i)) as Json;
      buf = buf.slice(i + 1);
      i = buf.indexOf("\n");
      if (process.env.FIXTURE_ACP_LOG)
        appendFileSync(process.env.FIXTURE_ACP_LOG, `${JSON.stringify(m)}\n`);
      const answer = (result: Json) => send({ jsonrpc: "2.0", id: m.id, result });
      if (m.method === "initialize") answer({ protocolVersion: 1 });
      if (m.method === "session/new") answer({ sessionId: "S1", configOptions: modeOptions() });
      if (m.method === "session/set_config_option") {
        sandbox = String((m.params as Json).value);
        answer({ configOptions: modeOptions() });
      }
      if (m.method === "session/prompt") {
        for (const [n, mode] of modes.entries()) acpCall(n, mode);
        verdict();
        setTimeout(() => answer({ stopReason: "end_turn" }), 20);
      }
    }
  });
}

if (shape === "claude" || shape === "codex") {
  // The prompt comes on standard input; this agent does not need it.
  process.stdin.resume();
  if (shape === "claude") claude();
  else codex();
  verdict();
  process.exit(0);
} else {
  acp();
}
