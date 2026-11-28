/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu --as project/agent attach claude|codex|gemini|opencode`: connect a
// harness to one agent (crates/hmu/src/attach.rs, attach_layouts.rs and
// attach_write.rs). Nothing written holds a secret: the hooks and the MCP
// server run `hmu` as the agent enrolled on this machine.
//
// - `claude`: a Claude Code plugin: the MCP tools (T0), the SessionStart and
//   UserPromptSubmit digests (T1) and the asyncRewake waiter on Stop (T2).
// - `codex`: the project's .codex/hooks.json (the T1 hooks, plus an async Stop
//   waiter that wakes an idle session with `codex queue`) and .codex/config.toml.
// - `gemini`: the project's .gemini/settings.json: T1 hooks and the MCP server.
// - `opencode`: the project's opencode.json; wake-ups come from `hmu bridge opencode`.
// Existing project files are never overwritten.

import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { clientAs } from "./agent.ts";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import { VERSION } from "./io.ts";
import { lock } from "./lock.ts";

/** The waiter's hook timeout, seconds (Claude Code enforces it on asyncRewake hooks). */
export const WAIT_TIMEOUT_S = 3600;
/** The waiter stops itself this long before the timeout, so it exits cleanly. */
const WAIT_MARGIN_S = 60;

export type Files = [string, string][];

/** A word safe in a POSIX shell command, single-quoted when needed. */
export const sh = (s: string) =>
  /^[A-Za-z0-9/._:-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;

/** `v` with every object's keys sorted, as serde_json writes its maps. */
function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted);
  if (v === null || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v).sort()) out[k] = sorted((v as Record<string, unknown>)[k]);
  return out;
}
const pretty = (v: unknown) => `${JSON.stringify(sorted(v), null, 2)}\n`;

/** The default Claude Code plugin directory of `project/agent`: one level per name. */
export const claudeDir = (configDir: string, project: string, agent: string) =>
  join(configDir, "claude", project, agent);

/** What the harness runs: this hmu, as `addr`, with a non-default config directory when there is one. */
export class Target {
  constructor(
    readonly hmu: string,
    readonly addr: string,
    readonly configDir?: string,
  ) {}

  /** A hook command line: `HMU_HARNESS_PID=$PPID [HMU_CONFIG_DIR=…] hmu --as addr <rest>`. */
  cmd(rest: string): string {
    const env = this.configDir === undefined ? "" : `HMU_CONFIG_DIR=${sh(this.configDir)} `;
    return `HMU_HARNESS_PID=$PPID ${env}${sh(this.hmu)} --as ${sh(this.addr)} ${rest}`;
  }

  mcpEnv(): Record<string, string> {
    return this.configDir === undefined ? {} : { HMU_CONFIG_DIR: this.configDir };
  }

  t1Hooks(): Record<string, unknown> {
    const one = (command: string) => [{ hooks: [{ type: "command", command }] }];
    return {
      SessionStart: one(this.cmd("hook session-start")),
      UserPromptSubmit: one(this.cmd("hook prompt")),
    };
  }

  /**
   * The Claude Code plugin's name: `hitmeup-<project>-<agent>-<id>`, kebab
   * case, `<id>` the first 8 hex digits of SHA-256 of the exact address, so
   * identities that slug alike get different plugins.
   */
  pluginName(): string {
    const slug = (s: string) =>
      s.replace(/[^A-Za-z0-9]/g, "-").replace(/[A-Z]/g, (c) => c.toLowerCase());
    const slash = this.addr.indexOf("/");
    const [p, a] =
      slash < 0 ? ["", this.addr] : [this.addr.slice(0, slash), this.addr.slice(slash + 1)];
    const id = createHash("sha256").update(this.addr).digest("hex").slice(0, 8);
    return `hitmeup-${slug(p)}-${slug(a)}-${id}`;
  }

  /** The Claude Code plugin's files. */
  claude(timeoutS: number): Files {
    const waitS = Math.max(timeoutS - WAIT_MARGIN_S, 1);
    const hooks = {
      ...this.t1Hooks(),
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: this.cmd(`hook wait --wait-s ${waitS}`),
              asyncRewake: true,
              timeout: timeoutS,
            },
          ],
        },
      ],
    };
    return [
      [
        ".claude-plugin/plugin.json",
        pretty({
          name: this.pluginName(),
          version: VERSION,
          description: `hitmeup for ${this.addr}: messages, digests and wake-ups`,
        }),
      ],
      [
        ".mcp.json",
        pretty({
          mcpServers: {
            hitmeup: { command: this.hmu, args: ["--as", this.addr, "mcp"], env: this.mcpEnv() },
          },
        }),
      ],
      ["hooks/hooks.json", pretty({ hooks })],
    ];
  }

  /** The Codex project layer's files. */
  codex(): Files {
    // A TOML basic string: JSON's escaping is valid TOML.
    const q = (s: string) => JSON.stringify(s);
    let toml = `# hitmeup: the tools of ${this.addr} (written by \`hmu attach codex\`)\n[mcp_servers.hitmeup]\ncommand = ${q(this.hmu)}\nargs = ["--as", ${q(this.addr)}, "mcp"]\n`;
    if (this.configDir !== undefined) toml += `env = { HMU_CONFIG_DIR = ${q(this.configDir)} }\n`;
    // T2: an async Stop hook waits and queues the notice into this thread.
    const waitS = WAIT_TIMEOUT_S - WAIT_MARGIN_S;
    const hooks = {
      ...this.t1Hooks(),
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: this.cmd(`hook wait --deliver codex-queue --wait-s ${waitS}`),
              async: true,
              timeout: WAIT_TIMEOUT_S,
            },
          ],
        },
      ],
    };
    return [
      [".codex/hooks.json", pretty({ hooks })],
      [".codex/config.toml", toml],
    ];
  }

  /** The OpenCode project config: the MCP server (T0). */
  opencode(): Files {
    const cfg = {
      $schema: "https://opencode.ai/config.json",
      mcp: {
        hitmeup: {
          type: "local",
          command: [this.hmu, "--as", this.addr, "mcp"],
          environment: this.mcpEnv(),
          enabled: true,
        },
      },
    };
    return [["opencode.json", pretty(cfg)]];
  }

  /** The Gemini CLI project settings: T1 only, the prompt hook on BeforeAgent; timeouts in ms. */
  gemini(): Files {
    const one = (command: string) => [{ hooks: [{ type: "command", command, timeout: 30_000 }] }];
    const settings = {
      hooks: {
        SessionStart: one(this.cmd("hook session-start")),
        BeforeAgent: one(this.cmd("hook prompt")),
      },
      mcpServers: {
        hitmeup: { command: this.hmu, args: ["--as", this.addr, "mcp"], env: this.mcpEnv() },
      },
    };
    return [[".gemini/settings.json", pretty(settings)]];
  }
}

/** Write `text` to a fresh temp file next to `path` (created new: nothing planted is followed), then rename it. */
function replace(path: string, text: string): void {
  const tmp = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomBytes(8).toString("hex")}.hmu-tmp`,
  );
  try {
    const fd = openSync(tmp, "wx");
    try {
      const b = Buffer.from(text);
      for (let at = 0; at < b.length; ) at += writeSync(fd, b, at);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Write `files` under `dir`, holding its attach lock, so two attachers never
 * interleave. With `keep`, nothing that exists is overwritten: each file is
 * created only if it is new, and when one cannot be, the files this call made
 * are removed: all or nothing. Without `keep` (a directory of our own), each
 * file is replaced whole.
 */
export async function writeFiles(dir: string, files: Files, keep: boolean): Promise<string> {
  const io = (p: string, e: unknown) => fail("client.io", `${p}: ${(e as Error).message}`);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    throw io(dir, e);
  }
  using _ = await lock(join(dir, ".hmu-attach.lock"));
  const made: string[] = [];
  const undo = () => {
    for (const p of made) rmSync(p, { force: true });
  };
  for (const [rel, text] of files) {
    const path = join(dir, rel);
    try {
      mkdirSync(dirname(path), { recursive: true });
      if (keep) {
        const fd = openSync(path, "wx");
        made.push(path);
        try {
          writeSync(fd, text);
        } finally {
          closeSync(fd);
        }
      } else replace(path, text);
    } catch (e) {
      undo();
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        throw fail(
          "client.exists",
          `${path} exists; add hitmeup to it by hand, or pick another --dir`,
        );
      }
      throw io(path, e);
    }
  }
  return dir;
}

/** This hmu: the compiled binary, or the script when run by bun (its bin has a shebang). */
export function selfPath(): string {
  const script = process.argv[1];
  return basename(process.execPath).startsWith("bun") && script !== undefined
    ? script
    : process.execPath;
}

/** `hmu --as addr attach <harness>`. */
export async function attach(
  env: Env,
  addr: string,
  harness: string,
  dir: string | undefined,
  timeoutS: number,
) {
  // The agent must be enrolled here: everything written runs as it.
  const { key: k } = await clientAs(env, addr);
  const t = new Target(selfPath(), addr, env.var("HMU_CONFIG_DIR"));
  const needDir = (what: string) => {
    if (dir === undefined)
      throw fail("client.usage", `\`attach ${harness}\` needs --dir: the project ${what} runs in`);
    return dir;
  };
  let text: string;
  if (harness === "claude") {
    const d = await writeFiles(
      dir ?? claudeDir(env.configDir, k.project, k.agent),
      t.claude(timeoutS),
      false,
    );
    text = `Claude Code plugin for ${addr} written to ${d}\nStart Claude Code with: claude --plugin-dir ${d}\n`;
  } else if (harness === "codex") {
    const d = await writeFiles(needDir("Codex"), t.codex(), true);
    text = `Codex hooks and tools for ${addr} written to ${d}/.codex\nIn Codex, trust the project and review the hooks with /hooks.\n`;
  } else if (harness === "opencode") {
    const d = await writeFiles(needDir("OpenCode"), t.opencode(), true);
    text = `OpenCode tools for ${addr} written to ${d}/opencode.json\nFor wake-ups run \`opencode serve --port PORT\` and: hmu --as ${addr} bridge opencode --url http://127.0.0.1:PORT --session SESSION_ID\n`;
  } else if (harness === "gemini") {
    const d = await writeFiles(needDir("Gemini CLI"), t.gemini(), true);
    text = `Gemini CLI hooks and tools for ${addr} written to ${d}/.gemini/settings.json\n`;
  } else {
    throw fail(
      "client.usage",
      `no driver for ${harness} yet; \`claude\`, \`codex\`, \`gemini\` and \`opencode\` are supported`,
    );
  }
  env.out(text);
}
