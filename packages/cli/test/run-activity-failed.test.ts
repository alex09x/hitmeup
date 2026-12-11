/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A shell command that fails keeps the first lines of what it printed, in
// every event format an agent gives: Claude's stream-json, Codex's
// `exec --json`, and ACP as Claude's adapter (content blocks), Codex's
// adapter (the terminal's output in `_meta`, piece by piece) and other
// agents (a raw output) send it.

import { describe, expect, test } from "bun:test";
import { activity } from "@hitmeup/proto";
import { Feed } from "../src/run-activity.ts";
import { MORE } from "../src/run-activity-output.ts";

const CMD = "fetch --from origin";
/** What a command printed on each stream, and its exit code. */
interface Ran {
  out: string;
  err: string;
  code: number;
}
type Event = Record<string, unknown>;
interface Family {
  name: string;
  source: activity.Source;
  /** What the format puts before the command's own first line. */
  prefix: string;
  /** Whether a command that ended well shows its output (as before). */
  done: boolean;
  /** The output of a failed command that printed nothing. */
  silent: string | undefined;
  events(r: Ran): Event[];
}

const both = (...parts: string[]) => parts.filter((p) => p !== "").join("\n");
const text = (t: string) => ({ type: "content", content: { type: "text", text: t } });
const call = (more: Event): Event => ({
  sessionUpdate: "tool_call",
  toolCallId: "t1",
  kind: "execute",
  title: CMD,
  ...more,
});
const update = (more: Event): Event => ({
  sessionUpdate: "tool_call_update",
  toolCallId: "t1",
  ...more,
});
const status = (r: Ran) => (r.code === 0 ? "completed" : "failed");
const pieces = (t: string, n: number) => t.match(new RegExp(`[^]{1,${n}}`, "g")) ?? [];
const terminal = (data: string) => ({ terminal_output_delta: { data, terminal_id: "t1" } });
const exit = (r: Ran) => ({
  terminal_exit: { exit_code: r.code, signal: null, terminal_id: "t1" },
});
const terminalCall = call({
  status: "in_progress",
  rawInput: { command: CMD, cwd: "/w" },
  content: [{ type: "terminal", terminalId: "t1" }],
  _meta: { terminal_info: { cwd: "/w", terminal_id: "t1" } },
});

const FAMILIES: Family[] = [
  {
    name: "Claude stream-json",
    source: "claude_stream",
    prefix: "Exit code 7\n",
    done: true,
    silent: "Exit code 7",
    events: (r) => [
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: CMD } }],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "c1",
              is_error: r.code !== 0,
              content: both(r.code === 0 ? "" : `Exit code ${r.code}`, r.out, r.err),
            },
          ],
        },
      },
    ],
  },
  {
    name: "Codex exec --json",
    source: "codex_json",
    prefix: "",
    done: true,
    silent: "Exit code 7",
    events: (r) => {
      const item = { id: "i1", type: "command_execution", command: CMD };
      const started = { ...item, aggregated_output: "", exit_code: null, status: "in_progress" };
      const ended = { ...item, aggregated_output: both(r.out, r.err), exit_code: r.code };
      return [
        { type: "item.started", item: started },
        { type: "item.completed", item: { ...ended, status: status(r) } },
      ];
    },
  },
  {
    name: "ACP content blocks (Claude's adapter)",
    source: "acp",
    prefix: "```\nExit code 7\n",
    done: true,
    silent: "```\nExit code 7\n```",
    events: (r) => {
      const said = both(r.out, r.err);
      const fenced =
        r.code === 0
          ? `\`\`\`console\n${said}\n\`\`\``
          : `\`\`\`\n${both(`Exit code ${r.code}`, said)}\n\`\`\``;
      return [
        call({ status: "pending", rawInput: { command: CMD } }),
        update({
          status: status(r),
          ...(r.code === 0 && said === "" ? {} : { content: [text(fenced)] }),
        }),
      ];
    },
  },
  {
    name: "ACP terminal output in pieces (Codex's adapter)",
    source: "acp",
    prefix: "",
    done: false,
    silent: "Exit code 7",
    events: (r) => [
      terminalCall,
      ...pieces(both(r.out, r.err), 37).map((data) => update({ _meta: terminal(data) })),
      update({ status: status(r), _meta: exit(r) }),
    ],
  },
  {
    name: "ACP terminal output at the end (Codex's adapter)",
    source: "acp",
    prefix: "",
    done: false,
    silent: "Exit code 7",
    events: (r) => {
      const said = both(r.out, r.err);
      const meta = { ...(said === "" ? {} : terminal(said)), ...exit(r) };
      return [terminalCall, update({ status: status(r), _meta: meta })];
    },
  },
  {
    name: "ACP raw output string",
    source: "acp",
    prefix: "",
    done: true,
    silent: undefined,
    events: (r) => [
      call({ status: "pending" }),
      update({ status: status(r), rawOutput: both(r.out, r.err) }),
    ],
  },
  {
    name: "ACP raw output streams",
    source: "acp",
    prefix: "",
    done: true,
    silent: "Exit code 7",
    events: (r) => [
      call({ status: "pending" }),
      update({ status: status(r), rawOutput: { stdout: r.out, stderr: r.err, exit_code: r.code } }),
    ],
  },
];

function play(source: activity.Source, events: Event[]): Feed {
  const f = new Feed(source, "/w");
  for (const [i, e] of events.entries()) {
    if (source === "acp") f.update(e, i + 1);
    else f.line(JSON.stringify(e), i + 1);
  }
  return f;
}

const lines = (word: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${word}-${i}`).join("\n");
const OUT = lines("out", 600);
const ERR = lines("err", 600);
const only = (f: Feed) => {
  const all = f.take();
  expect(all.length).toBe(1);
  return all[0] as activity.Entry;
};
const bounded = (e: activity.Entry) => {
  expect([...(e.output ?? "")].length).toBeLessThanOrEqual(activity.OUTPUT_MAX);
  expect(activity.entryError(e)).toBeUndefined();
};

describe.each(FAMILIES)("a failed command, $name", (fam) => {
  const run = (r: Partial<Ran>) => fam.events({ out: "", err: "", code: 7, ...r });

  test("long stdout begins with its first lines, in a bounded excerpt", () => {
    const e = only(play(fam.source, run({ out: OUT })));
    expect(e.state).toBe("failed");
    expect(e.output?.startsWith(`${fam.prefix}out-0\nout-1\nout-2\n`)).toBe(true);
    expect(e.output).toContain(`\n${MORE}\n`);
    expect(e.output).toContain("out-599");
    bounded(e);
  });

  test("long stderr begins with its first lines", () => {
    const e = only(play(fam.source, run({ err: ERR })));
    expect(e.output?.startsWith(`${fam.prefix}err-0\nerr-1\nerr-2\n`)).toBe(true);
    bounded(e);
  });

  test("output far over what is kept still begins with its first lines", () => {
    const e = only(play(fam.source, run({ out: lines("out", 5000), err: "the last word" })));
    expect(e.output?.startsWith(`${fam.prefix}out-0\nout-1\n`)).toBe(true);
    expect(e.output).toContain(`\n${MORE}\n`);
    expect(e.output).toContain("the last word");
    bounded(e);
  });

  test("short output is kept whole", () => {
    const e = only(play(fam.source, run({ out: "one\ntwo", err: "fetch: no route to host" })));
    expect(e.output).toContain("one\ntwo\nfetch: no route to host");
    expect(e.output).not.toContain(MORE);
  });

  test("a command that printed nothing stays readable", () => {
    const e = only(play(fam.source, run({})));
    expect([e.kind, e.title, e.state]).toEqual(["command", CMD, "failed"]);
    expect(e.output ?? null).toBe(fam.silent ?? null);
    bounded(e);
  });

  test("repeated events give one entry with the same output", () => {
    const events = run({ out: OUT, err: "fetch: failed" });
    const once = only(play(fam.source, events));
    const all = play(
      fam.source,
      events.flatMap((e) => [e, e]),
    );
    expect(all.take().length).toBe(1);
    expect(all.take()).toEqual([]);
    const ends = [events[0] as Event, ...events, events.at(-1) as Event];
    expect(once.output).toBeDefined();
    expect(only(play(fam.source, ends)).output ?? null).toBe(once.output ?? null);
  });

  test("a successful command shows what it showed before", () => {
    const ok = (r: Partial<Ran>) => only(play(fam.source, run({ code: 0, ...r })));
    const short = ok({ out: "one\ntwo" });
    expect(short.state).toBe("done");
    const fence = fam.prefix.startsWith("```");
    const whole = (t: string) => activity.output(fence ? `\`\`\`console\n${t}\n\`\`\`` : t);
    // null: the format showed no output of such a command before either.
    const before = (t: string) => (fam.done ? whole(t) : null);
    expect(short.output ?? null).toBe(before("one\ntwo"));
    // Long output: the end, exactly as `activity.output` cuts all of it.
    for (const n of [600, 5000]) {
      const said = both(lines("out", n), "done");
      expect(ok({ out: lines("out", n), err: "done" }).output ?? null).toBe(before(said));
    }
  });

  test("a secret the command printed is masked", () => {
    const err = `auth failed with SERVICE_TOKEN=synthetic-value-of-a-token\n${ERR}`;
    const e = only(play(fam.source, run({ err })));
    expect(e.output).toContain("SERVICE_TOKEN=***");
    expect(e.output).not.toContain("synthetic-value-of-a-token");
  });
});

describe("ACP output that comes before the failure", () => {
  const start = call({ status: "pending" });
  const failed = update({ status: "failed" });
  const early = (u: Event) => only(play("acp", [start, update(u), failed]));

  test("a long raw output string of a running command keeps its first lines", () => {
    const e = early({ status: "in_progress", rawOutput: both(OUT, ERR) });
    expect(e.output?.startsWith("out-0\nout-1\n")).toBe(true);
    expect(e.output).toContain("err-599");
    bounded(e);
  });

  test("long content of a running command keeps its first lines", () => {
    const e = early({ status: "in_progress", content: [text(ERR)] });
    expect(e.output?.startsWith("err-0\nerr-1\n")).toBe(true);
    bounded(e);
  });

  test("each raw stream begins with its first lines, however long the others", () => {
    const e = early({ rawOutput: { output: OUT, stdout: OUT, stderr: ERR } });
    expect(e.output?.startsWith("out-0\nout-1\n")).toBe(true);
    expect(e.output).toContain("\nerr-0\nerr-1\n");
    bounded(e);
  });

  test("the same early output of a command that then succeeds is not cut", () => {
    const raw = { output: OUT, stdout: OUT, stderr: ERR };
    const f = play("acp", [start, update({ rawOutput: raw }), update({ status: "completed" })]);
    expect(only(f).output).toBe(activity.output(both(OUT, OUT, ERR)));
  });

  test("a running command shows the end of its output until it fails", () => {
    const f = play("acp", [start, update({ status: "in_progress", rawOutput: OUT })]);
    expect(only(f).output).toBe(activity.output(OUT));
    f.update(failed, 9);
    expect(only(f).output?.startsWith("out-0\nout-1\n")).toBe(true);
  });

  test("a terminal's output read as a file is kept once the call fails", () => {
    const read = { ...terminalCall, kind: "read", title: "Read file 'notes.txt'" };
    const said = update({ _meta: terminal("cat: notes.txt: No such file or directory\n") });
    const f = play("acp", [read, said]);
    expect(only(f).output).toBeUndefined();
    f.update(update({ status: "failed", rawOutput: { exit_code: 1 } }), 9);
    expect(only(f).output).toBe("cat: notes.txt: No such file or directory");
  });
});

describe("failed tool call output", () => {
  const acp = (u: Event, kind = "execute") =>
    only(play("acp", [call({ status: "pending", kind }), update({ status: "failed", ...u })]));

  test("a long first line is cut, and the last lines stay", () => {
    const e = acp({ rawOutput: `${"x".repeat(9000)}\nlast line` });
    expect(e.output?.startsWith("xxx")).toBe(true);
    expect(e.output?.endsWith(`\n${MORE}\nlast line`)).toBe(true);
    bounded(e);
  });
  test("the excerpt is whole lines: the first, the mark, the last", () => {
    const e = acp({ rawOutput: lines("line", 900) });
    const shown = e.output?.split("\n") ?? [];
    expect(shown.filter((l) => !/^line-\d+$/.test(l))).toEqual([MORE]);
    expect([shown[0], shown.at(-1)]).toEqual(["line-0", "line-899"]);
  });
  test("ACP rawOutput object error / stderr / message", () => {
    expect(acp({ rawOutput: { error: "bad" } }).output).toBe("bad");
    expect(acp({ rawOutput: { stderr: "err text" } }).output).toBe("err text");
    expect(acp({ rawOutput: { error: { message: "deep" } } }).output).toBe("deep");
    expect(acp({ rawOutput: { message: "msg" } }, "read").output).toBe("msg");
  });
  test("several content blocks", () => {
    expect(acp({ content: [text("from block"), text("and another")] }).output).toBe(
      "from block\nand another",
    );
  });
});
