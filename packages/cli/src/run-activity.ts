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
// query as the title; its result only changes the entry's state and, for a
// command or a failed call, its output (run-activity-output.ts).

import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { activity, maskRegistered } from "@hitmeup/proto";
import {
  ACP_KINDS,
  acpSaid,
  acpState,
  acpWhat,
  arr,
  bare,
  codexSaid,
  firstLine,
  o,
  s,
  textOf,
} from "./run-activity-json.ts";
import { type Heard, heard, type Said, shown } from "./run-activity-output.ts";
import { SessionUsage } from "./run-usage.ts";

export { textOf };

type Kind = activity.Kind;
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

/** The entries read so far, and which changed since they were last taken. */
export class Feed {
  readonly #trees: string[];
  readonly #entries: Entry[] = [];
  #first = 0;
  readonly #ids = new Map<string, number>();
  readonly #changed = new Set<number>();
  /** What each tool call printed, bounded: a call that fails later still has its first lines. */
  readonly #said = new Map<number, Said>();
  /** The calls whose output or state changed since their output was last shown. */
  readonly #stale = new Set<number>();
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

  /**
   * An agent's note: its first non-empty line is the title (as ever), the
   * whole text goes to the output, masked and bounded by `activity.output`.
   */
  #say(id: string | undefined, text: string, at: number): void {
    const safe = maskRegistered(text);
    const first = firstLine(safe);
    if (first === undefined) return;
    const n = this.next();
    this.#add(id, "message", first, undefined, at);
    const known = id === undefined ? undefined : this.#ids.get(id);
    this.#put(known ?? n, activity.output(safe.trim()));
  }

  /** `text`, masked and bounded, as entry `n`'s output when it says something new. */
  #put(n: number, text: string): void {
    const e = this.#at(n);
    if (e !== undefined && text.trim() !== "" && e.output !== text) {
      e.output = text;
      this.#changed.add(n);
    }
  }

  /** Whether the call `id` has not ended yet. */
  #open(id: unknown): boolean {
    const st = typeof id === "string" ? this.#at(this.#ids.get(id) ?? -1)?.state : undefined;
    return st !== "done" && st !== "failed";
  }

  /**
   * What an event tells of the output of call `n`. A command keeps it; a call
   * of another kind only once it has failed, but its terminal's output always.
   * `open`: the call had not ended before the event.
   */
  #hear(n: number | undefined, h: Heard, open = true): void {
    const e = n === undefined ? undefined : this.#at(n);
    if (n === undefined || e === undefined) return;
    const was = this.#said.get(n);
    const now = heard(was, h, e.kind === "command" || e.state === "failed", open);
    if (now === undefined || now === was) return;
    this.#said.set(n, now);
    this.#stale.add(n);
  }

  /** The output of the calls that printed or changed state, as their state shows it; other kinds keep none unless failed. */
  #show(): void {
    for (const n of this.#stale) {
      const e = this.#at(n);
      const said = this.#said.get(n);
      const failed = e?.state === "failed";
      if (e !== undefined && said !== undefined && (e.kind === "command" || failed))
        this.#put(n, shown(said, failed));
    }
    this.#stale.clear();
  }

  #set(n: number, state: State | undefined): void {
    const e = this.#at(n);
    if (e !== undefined && state !== undefined && e.state !== state) {
      e.state = state;
      this.#changed.add(n);
      this.#stale.add(n);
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
    this.#show();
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
        if (firstLine(text) !== undefined) {
          this.#say(undefined, text, at);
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
        this.#hear(this.#ids.get(id), { whole: [textOf(o(c).content)] });
      }
    }
  }

  #codex(v: unknown, at: number): void {
    const item = o(o(v).item);
    const id = item.id;
    if (typeof id !== "string") return;
    const type = o(v).type;
    let state: State | undefined = type === "item.completed" ? "done" : "running";
    if (
      item.status === "failed" ||
      item.status === "declined" ||
      (item.type === "command_execution" &&
        typeof item.exit_code === "number" &&
        item.exit_code !== 0)
    )
      state = "failed";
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
        this.#say(id, t, at);
        return;
      }
      default:
        return;
    }
    this.#add(id, kind, text, state, at);
    this.#hear(this.#ids.get(id), codexSaid(item));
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
      const open = this.#open(id);
      this.#add(id, kind, text, acpState(o(u).status) ?? "running", at);
      this.#hear(id === undefined ? undefined : this.#ids.get(id), acpSaid(u), open);
    } else if (what === "tool_call_update") {
      const id = o(u).toolCallId;
      const n = typeof id === "string" ? this.#ids.get(id) : undefined;
      if (n === undefined) return;
      // The input often comes after the call itself.
      const text = this.#what(this.#at(n)?.kind ?? "other", u);
      if (text !== undefined) this.#retitle(n, text);
      // The output may come before the failure, in an update of its own.
      const open = this.#open(id);
      const st = acpState(o(u).status);
      if (st !== undefined) this.#set(n, st);
      this.#hear(n, acpSaid(u), open);
    } else if (what === "usage_update") {
      this.usage.update(o(u));
    }
  }

  /** The message written so far becomes an entry; at the end of a turn too. */
  flush(at: number): void {
    const text = this.#message;
    this.#message = "";
    if (firstLine(text) !== undefined) {
      this.#say(undefined, text, at);
      this.lastMessage = text.trim();
    }
  }

  /** An entry of the Runner's own, such as a refused permission. */
  note(kind: Kind, text: string, state: State | undefined, at: number): void {
    this.#add(undefined, kind, text, state, at);
  }

  #what(kind: Kind, u: unknown): string | undefined {
    return acpWhat(kind, u, (p) => this.rel(p));
  }
}
