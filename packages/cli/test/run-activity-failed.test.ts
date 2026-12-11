/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A tool call that ends failed keeps the first lines of its error text.

import { describe, expect, test } from "bun:test";
import { Feed } from "../src/run-activity.ts";

function acp(update: Record<string, unknown>, kind = "execute"): Feed {
  const f = new Feed("acp", "/w");
  const call = { sessionUpdate: "tool_call", toolCallId: "t", kind, title: "x y" };
  f.update({ ...call, status: "pending" }, 1);
  f.update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "failed", ...update }, 2);
  return f;
}

const last = (f: Feed) => f.take().at(-1);

describe("failed tool call output", () => {
  test("ACP rawOutput string", () => {
    const e = last(acp({ rawOutput: "boom: no such file\nsecond" }));
    expect(e?.state).toBe("failed");
    expect(e?.output).toBe("boom: no such file\nsecond");
  });
  test("ACP rawOutput object error / stderr / message", () => {
    expect(last(acp({ rawOutput: { error: "bad" } }))?.output).toBe("bad");
    expect(last(acp({ rawOutput: { stderr: "err text" } }))?.output).toBe("err text");
    expect(last(acp({ rawOutput: { error: { message: "deep" } } }))?.output).toBe("deep");
    expect(last(acp({ rawOutput: { message: "msg" } }, "read"))?.output).toBe("msg");
  });
  test("ACP content blocks", () => {
    const content = [{ type: "content", content: { type: "text", text: "from block" } }];
    expect(last(acp({ content }))?.output).toBe("from block");
  });
  test("Claude is_error tool_result", () => {
    const f = new Feed("claude_stream", "/w");
    const use = { type: "tool_use", id: "c1", name: "Bash", input: { command: "false" } };
    f.line(JSON.stringify({ type: "assistant", message: { content: [use] } }), 1);
    const res = { type: "tool_result", tool_use_id: "c1", is_error: true, content: "exit 1: nope" };
    f.line(JSON.stringify({ type: "user", message: { content: [res] } }), 2);
    const e = last(f);
    expect(e?.state).toBe("failed");
    expect(e?.output).toBe("exit 1: nope");
  });
  test("Codex failed command_execution", () => {
    const f = new Feed("codex_json", "/w");
    const item = { id: "i", type: "command_execution", command: "false" };
    f.line(JSON.stringify({ type: "item.started", item }), 1);
    const done = { ...item, status: "failed", aggregated_output: "cannot run\n" };
    f.line(JSON.stringify({ type: "item.completed", item: done }), 2);
    const e = last(f);
    expect(e?.state).toBe("failed");
    expect(e?.output).toBe("cannot run");
  });
});
