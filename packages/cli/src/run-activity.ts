/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The activity list of a Run from its program's own event stream
// (crates/hmu/src/run_activity.rs and run_activity_acp.rs): Claude Code's
// `--output-format stream-json`, Codex's `exec --json`, ACP v1
// `session/update`. A tool call becomes an entry with its file, command or
// query as the title; its result only changes the entry's state.

import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { activity } from "@hitmeup/proto";
import { SessionUsage } from "./run-usage.ts";

type Kind = activity.Kind;

/** An ACP tool call's kind as an entry's kind; any other is "other" (`think` is skipped). */
const ACP_KINDS = new Map<string, Kind>([
  ["read", "read"],
  ["fetch", "read"],
  ["edit", "edit"],
  ["delete", "edit"],
  ["move", "edit"],
  ["search", "search"],
  ["execute", "command"],
]);
type State = activity.State;
type Entry = activity.Entry;
type Src = activity.Source;

/** The tool a program is, by its name: `claude` or `codex` (their ACP adapters too). */
export function toolOf(argv: string[]): "claude" | "codex" | undefined {
  const name = argv[0] === undefined ? "" : basename(argv[0]);
  if (name === "claude" || name === "claude-agent-acp") return "claude";
  if (name === "codex" || name === "codex-acp") return "codex";
  return undefined;
}

/** Which stream a command gives, from its program and switches. */
export function sourceOf(argv: string[]): Src {
  const has = (s: string) => argv.includes(s);
  if (argv[0] !== undefined && basename(argv[0]).endsWith("-acp")) return "acp";
  const tool = toolOf(argv);
  if (tool === "claude" && (has("stream-json") || has("--output-format=stream-json")))
    return "claude_stream";
  if (tool === "codex" && has("--json")) return "codex_json";
  return "none";
}

/** Whether `argv` asks for an event stream of its own rather than speaking ACP. */
export const streams = (argv: string[]) => ["claude_stream", "codex_json"].includes(sourceOf(argv));

/** The text of a tool result: a string, or the text parts of a list. */
export function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (!Array.isArray(v)) return "";
  return v
    .map((p) => {
      if (typeof p === "string") return p;
      return typeof p?.text === "string" ? p.text : undefined;
    })
    .filter((t): t is string => t !== undefined)
    .join("\n");
}

type J = Record<string, unknown>;
const o = (v: unknown): J =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as J) : {};
const s = (v: unknown, k: string) => (typeof o(v)[k] === "string" ? (o(v)[k] as string) : "");
const arr = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []);
const firstLine = (t: string) => t.split("\n").find((l) => l.trim() !== "");

/** A title without the backticks some adapters put around a command. */
const bare = (t: string) =>
  t
    .trim()
    .replace(/^`+|`+$/g, "")
    .trim();
/** Only a tool's name: one word with no path, such as "Terminal". */
const generic = (t: string) => t !== "" && !/[ /.*]/.test(t);

function acpState(v: unknown): State | undefined {
  if (v === "pending" || v === "in_progress") return "running";
  if (v === "completed") return "done";
  if (v === "failed") return "failed";
  return undefined;
}

/** What an ACP tool call said: its content blocks' text, else its raw output. */
function acpSaid(u: unknown): string | undefined {
  const blocks = arr(o(u).content)
    .map((c) => s(o(c).content, "text"))
    .filter((t) => t !== "");
  if (blocks.length > 0) return blocks.join("\n");
  const raw = o(u).rawOutput;
  if (typeof raw === "string") return raw;
  const parts = ["output", "stdout", "stderr"].map((k) => s(raw, k)).filter((x) => x !== "");
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/** The entries read so far, and which changed since they were last taken. */
export class Feed {
  readonly #trees: string[];
  readonly #entries: Entry[] = [];
  #first = 0;
  readonly #ids = new Map<string, number>();
  readonly #changed = new Set<number>();
  /** The agent's last words, for a stream that has no other final text. */
  lastMessage: string | undefined;
  /** ACP sends a message in chunks: the one being written. */
  #message = "";
  /** The session's `usage_update`s (ACP). */
  readonly usage = new SessionUsage();

  constructor(
    readonly source: Src,
    tree: string,
  ) {
    this.#trees = [tree];
    try {
      this.#trees.push(realpathSync(tree));
    } catch {
      // Not there.
    }
  }

  /** A feed whose first entry is number `first`. */
  startingAt(first: number): this {
    this.#first = first;
    return this;
  }

  /** The number its next entry gets. */
  next(): number {
    return this.#first + this.#entries.length;
  }

  #at(n: number): Entry | undefined {
    return n < this.#first ? undefined : this.#entries[n - this.#first];
  }

  rel(p: string): string {
    for (const t of this.#trees) {
      if (p.startsWith(t)) {
        const r = p.slice(t.length).replace(/^\/+/, "");
        if (r !== "") return r;
      }
    }
    return p;
  }

  #relWords(title: string): string {
    return title
      .split(" ")
      .map((w) => this.rel(w))
      .join(" ");
  }

  #add(
    id: string | undefined,
    kind: Kind,
    text: string,
    state: State | undefined,
    at: number,
  ): void {
    const t = activity.title(text);
    if (t === "" || this.next() >= activity.MAX_ENTRIES) return;
    const known = id === undefined ? undefined : this.#ids.get(id);
    if (known !== undefined) {
      this.#set(known, state);
      return;
    }
    const n = this.next();
    if (id !== undefined) this.#ids.set(id, n);
    const e: Entry = { n, at, kind, title: t };
    if (state !== undefined) e.state = state;
    this.#entries.push(e);
    this.#changed.add(n);
  }

  /** The output so far of command entry `n` (its end, masked); other kinds keep none. */
  output(n: number, text: string): void {
    const tail = activity.output(text);
    const e = this.#at(n);
    if (e !== undefined && e.kind === "command" && tail.trim() !== "" && e.output !== tail) {
      e.output = tail;
      this.#changed.add(n);
    }
  }

  #outputOf(id: string, text: string): void {
    const n = this.#ids.get(id);
    if (n !== undefined) this.output(n, text);
  }

  #set(n: number, state: State | undefined): void {
    const e = this.#at(n);
    if (e !== undefined && state !== undefined && e.state !== state) {
      e.state = state;
      this.#changed.add(n);
    }
  }

  #retitle(n: number, text: string): void {
    const t = activity.title(text);
    const e = this.#at(n);
    if (e !== undefined && t !== "" && e.title !== t) {
      e.title = t;
      this.#changed.add(n);
    }
  }

  #done(id: string, failed: boolean): void {
    const n = this.#ids.get(id);
    if (n !== undefined) this.#set(n, failed ? "failed" : "done");
  }

  /** One line of the stream. */
  line(line: string, at: number): void {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      return;
    }
    if (this.source === "claude_stream") this.#claude(v, at);
    else if (this.source === "codex_json") this.#codex(v, at);
  }

  /** The entries that are new or changed since the last call. */
  take(): Entry[] {
    const out = [...this.#changed]
      .sort((a, b) => a - b)
      .flatMap((n) => {
        const e = this.#at(n);
        return e === undefined ? [] : [{ ...e }];
      });
    this.#changed.clear();
    return out;
  }

  #claude(v: unknown, at: number): void {
    const type = o(v).type;
    for (const c of arr(o(o(v).message).content)) {
      const ct = o(c).type;
      if (type === "assistant" && ct === "text") {
        const text = s(c, "text");
        const first = firstLine(text);
        if (first !== undefined) {
          this.#add(undefined, "message", first, undefined, at);
          this.lastMessage = text.trim();
        }
      } else if (type === "assistant" && ct === "tool_use") {
        const i = o(c).input;
        const path = () => this.rel(s(i, "file_path"));
        const name = s(c, "name");
        let kind: Kind;
        let text: string;
        if (name === "Read") [kind, text] = ["read", path()];
        else if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(name))
          [kind, text] = ["edit", path()];
        else if (name === "Bash") [kind, text] = ["command", s(i, "command")];
        else if (name === "Grep" || name === "Glob") [kind, text] = ["search", s(i, "pattern")];
        else if (name === "WebSearch") [kind, text] = ["search", s(i, "query")];
        else if (name === "WebFetch") [kind, text] = ["read", s(i, "url")];
        else if (name === "TodoWrite") continue;
        else [kind, text] = ["other", `${name} ${s(i, "description")}`];
        const id = o(c).id;
        this.#add(typeof id === "string" ? id : undefined, kind, text, "running", at);
      } else if (type === "user" && ct === "tool_result") {
        const id = s(c, "tool_use_id");
        this.#done(id, o(c).is_error === true);
        this.#outputOf(id, textOf(o(c).content));
      }
    }
  }

  #codex(v: unknown, at: number): void {
    const item = o(o(v).item);
    const id = item.id;
    if (typeof id !== "string") return;
    const type = o(v).type;
    let state: State | undefined = type === "item.completed" ? "done" : "running";
    if (item.status === "failed" || item.status === "declined") state = "failed";
    let kind: Kind;
    let text: string;
    switch (item.type) {
      case "command_execution":
        [kind, text] = ["command", s(item, "command")];
        break;
      case "file_change":
        [kind, text] = [
          "edit",
          arr(item.changes)
            .map((c) => o(c).path)
            .filter((p): p is string => typeof p === "string")
            .map((p) => this.rel(p))
            .join(", "),
        ];
        break;
      case "web_search":
        [kind, text] = ["search", s(item, "query")];
        break;
      case "mcp_tool_call":
        [kind, text] = ["other", `${s(item, "server")}.${s(item, "tool")}`];
        break;
      case "agent_message": {
        const t = s(item, "text");
        if (type === "item.completed" && t.trim() !== "") this.lastMessage = t.trim();
        [kind, text] = ["message", firstLine(t) ?? ""];
        break;
      }
      default:
        return;
    }
    if (kind === "message") state = undefined;
    this.#add(id, kind, text, state, at);
    if (typeof item.aggregated_output === "string") this.#outputOf(id, item.aggregated_output);
  }

  /** One ACP `session/update`'s `update`. */
  update(u: unknown, at: number): void {
    const what = o(u).sessionUpdate;
    if (what === "agent_message_chunk") {
      const t = o(o(u).content).text;
      if (typeof t === "string") this.#message += t;
    } else if (what === "tool_call") {
      this.flush(at);
      const k = o(u).kind;
      if (k === "think") return;
      const kind: Kind = (typeof k === "string" ? ACP_KINDS.get(k) : undefined) ?? "other";
      const title = o(u).title;
      const text =
        this.#what(kind, u) ?? (typeof title === "string" ? this.#relWords(bare(title)) : "");
      const id = typeof o(u).toolCallId === "string" ? (o(u).toolCallId as string) : undefined;
      this.#add(id, kind, text, acpState(o(u).status) ?? "running", at);
      const n = id === undefined ? undefined : this.#ids.get(id);
      const out = acpSaid(u);
      if (n !== undefined && out !== undefined) this.output(n, out);
    } else if (what === "tool_call_update") {
      const id = o(u).toolCallId;
      const n = typeof id === "string" ? this.#ids.get(id) : undefined;
      if (n === undefined) return;
      // The input often comes after the call itself.
      const text = this.#what(this.#at(n)?.kind ?? "other", u);
      if (text !== undefined) this.#retitle(n, text);
      const out = acpSaid(u);
      if (out !== undefined) this.output(n, out);
      const st = acpState(o(u).status);
      if (st !== undefined) this.#set(n, st);
    } else if (what === "usage_update") {
      this.usage.update(o(u));
    }
  }

  /** The message written so far becomes an entry; at the end of a turn too. */
  flush(at: number): void {
    const text = this.#message.trim();
    this.#message = "";
    const first = firstLine(text);
    if (first !== undefined) {
      this.#add(undefined, "message", first, undefined, at);
      this.lastMessage = text;
    }
  }

  /** An entry of the Runner's own, such as a refused permission. */
  note(kind: Kind, text: string, state: State | undefined, at: number): void {
    this.#add(undefined, kind, text, state, at);
  }

  /** What a tool call did, from its input; else its title when more than a tool's name. */
  #what(kind: Kind, u: unknown): string | undefined {
    const raw = o(u).rawInput;
    const v = (k: string) => {
      const x = o(raw)[k];
      return typeof x === "string" && x.trim() !== "" ? x : undefined;
    };
    let found: string | undefined;
    if (kind === "command") {
      const c = o(raw).command;
      // A command as argv (its words) or as one string.
      let line = typeof c === "string" ? c : undefined;
      if (Array.isArray(c)) {
        const w = c.filter((x): x is string => typeof x === "string");
        line = w.length > 0 ? w.join(" ") : undefined;
      }
      found = line === undefined ? undefined : this.#relWords(line.trim());
    } else if (kind === "read" || kind === "edit") {
      const p = s(arr(o(u).locations)[0], "path") || v("file_path") || v("path");
      found = p === undefined || p === "" ? undefined : this.rel(p);
    } else if (kind === "search") {
      found = v("pattern") ?? v("query");
    }
    if (found !== undefined && found !== "") return found;
    const t = o(u).title;
    if (typeof t !== "string") return undefined;
    const b = bare(t);
    return generic(b) ? undefined : this.#relWords(b);
  }
}
