/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent's note keeps its first line as the title and the whole text as the
// output, for Claude, Codex and ACP alike.

import { describe, expect, test } from "bun:test";
import { activity } from "@hitmeup/proto";
import { Feed } from "../src/run-activity.ts";

const MULTI = "\nFirst line of the note.\n\nSecond paragraph.\n- a point";
const WHOLE = "First line of the note.\n\nSecond paragraph.\n- a point";
// 300 lines of 20 characters: far over the 4000-character limit.
const LONG = Array.from({ length: 300 }, (_, i) => `line ${String(i).padStart(3, "0")} xxxxxxxxx`);

function claude(text: string): Feed {
  const f = new Feed("claude_stream", "/w");
  f.line(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }), 1);
  return f;
}

function codex(text: string): Feed {
  const f = new Feed("codex_json", "/w");
  const item = { id: "m1", type: "agent_message", text };
  f.line(JSON.stringify({ type: "item.started", item: { ...item, text: "" } }), 1);
  f.line(JSON.stringify({ type: "item.completed", item }), 2);
  return f;
}

function acp(text: string): Feed {
  const f = new Feed("acp", "/w");
  const half = Math.floor(text.length / 2);
  for (const t of [text.slice(0, half), text.slice(half)]) {
    f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } }, 1);
  }
  f.flush(2);
  return f;
}

const KINDS: [string, (t: string) => Feed][] = [
  ["Claude", claude],
  ["Codex", codex],
  ["ACP", acp],
];

describe.each(KINDS)("a %s note", (_name, make) => {
  test("a multi-line note: first line is the title, the whole text the output", () => {
    const [e, ...rest] = make(MULTI).take();
    expect(rest).toEqual([]);
    expect(e?.kind).toBe("message");
    expect(e?.title).toBe("First line of the note.");
    expect(e?.output).toBe(WHOLE);
    expect(activity.entryError(e as activity.Entry)).toBeUndefined();
  });

  test("a note over the limit is cut by whole lines, marked, at most 4000 characters", () => {
    const [e] = make(LONG.join("\n")).take();
    const out = e?.output ?? "";
    expect(out.startsWith(activity.DROPPED)).toBe(true);
    expect([...out].length).toBeLessThanOrEqual(activity.OUTPUT_MAX);
    expect(out.endsWith(LONG.at(-1) as string)).toBe(true);
    // The title is still the first line, even though the output dropped it.
    expect(e?.title).toBe("line 000 xxxxxxxxx");
    expect(activity.entryError(e as activity.Entry)).toBeUndefined();
  });

  test("a long first line is cut for the title only, and a secret is masked", () => {
    const first = `${"w".repeat(300)}`;
    const [e] = make(`${first}\nmore`).take();
    expect([...(e?.title ?? "")].length).toBe(activity.TITLE_MAX);
    expect(e?.title.endsWith("…")).toBe(true);
    expect(e?.output).toBe(`${first}\nmore`);
  });
});
