/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The key of an agent that runs on an API key (the catalog's api_key
// setting), from the macOS Keychain into the environment of that agent's
// process only. At the start of the agent the key is read with `security
// find-generic-password -s <service> -w`, registered for masking, and given
// as these entries and no others:
//
// - Claude Code: ANTHROPIC_API_KEY and its own CLAUDE_CONFIG_DIR;
// - Codex: its own CODEX_HOME, OPENAI_API_KEY and CODEX_API_KEY.
//
// The own folder is `<worker state>/agent-home/<agent>` (0700). A Codex home
// is prepared before the key is read (agent-key-codex.ts) and the program that
// starts is shown to take a key from the environment (agent-key-probe.ts);
// Codex is never logged in, and a command that sets the credential store
// itself is refused. When anything of it fails the Run is refused with a plain
// reason that names the agent and the service, the key is not read, and there
// is no fallback to a file store or a login. While the agent runs and after it
// (also a failed or stopped one) the key is masked in the files the agent
// writes for the Run, and its own folder is scanned as a backstop: a file with
// the key is deleted and the agent switched off. The shared ~/.codex and
// ~/.claude are never touched here. The key is never written to a file, argv
// or a log by this code.

import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type ApiKey,
  forgetSecret,
  KEYCHAIN_PREFIX,
  keychainOk,
  maskRegistered,
  registerSecret,
} from "@hitmeup/proto";
import {
  codexPreflight,
  keylessEnv,
  removeCredentials,
  runQuiet,
  storeOverride,
  writeCodexConfig,
} from "./agent-key-codex.ts";
import { type Starts, takesKey } from "./agent-key-probe.ts";
import { maskFiles, scanFor } from "./agent-key-scan.ts";

export { maskFiles, scanFor };

/** The tools that take an API key from the environment. */
export type KeyTool = "claude" | "codex";

/** The programs the machine runs around the agent; injectable for fakes. */
export interface KeyPrograms {
  security: string;
}

export interface KeyDeps {
  programs?: Partial<KeyPrograms>;
  /** Switch the agent off in the ledger with `why` (the guarantee was broken). */
  switchOff(agent: string, why: string): void;
  /** Why the agent is switched off; undefined while it may run. */
  off?(): string | undefined;
  /** How long the probe waits for the program to use the probe key (ms); tests make it short. */
  probeMs?: number;
}

/** What one start of the agent gets, and the backstop after it. */
export interface KeyLaunch {
  /** The entries of the agent's process, and no others. */
  set: [string, string][];
  /** The agent's own folder. */
  home: string;
  /**
   * While the agent runs: the key masked in the files of the Run's own `folders`
   * that the agent writes (its report); a file it has not finished is left for `after`.
   */
  mask(folders: string[]): void;
  /**
   * After the agent ended: the same masking for the last time, and the backstop
   * scan of its own folder. Why the agent was switched off, if it was.
   */
  after(folders?: string[]): string | undefined;
}

export interface Refused {
  refused: string;
}

/** An agent of the catalog that runs on an API key, for the Runs of one chosen place. */
export interface KeyAgent {
  readonly agent: string;
  readonly service: string;
  /** Prepare the agent's folder and read the key for a start of `argv`, or why the Run is refused. */
  launch(argv: string[]): Promise<KeyLaunch | Refused>;
  /** The Run is over: the keys it read leave the mask registry. */
  forget(): void;
}

export const SECURITY = "/usr/bin/security";
const SECURITY_MS = 30_000;
/**
 * Programs whose next word is the program that runs (an npx-like launcher).
 * Never `env` or any wrapper that takes assignments: those could replace the
 * agent's own CODEX_HOME that the preflight checked.
 */
const LAUNCHERS = new Set(["npx", "bunx", "pnpx", "node", "bun"]);
const TOOLS: Record<string, KeyTool> = {
  claude: "claude",
  "claude-agent-acp": "claude",
  "claude-code-acp": "claude",
  codex: "codex",
  "codex-acp": "codex",
};

/** The index of the program word of a command: its first, or the one an npx-like launcher starts. */
function programIndex(argv: string[]): number {
  const first = argv[0];
  if (first === undefined || !LAUNCHERS.has(basename(first))) return 0;
  const i = argv.findIndex((w, n) => n > 0 && !w.startsWith("-"));
  return i < 0 ? 0 : i;
}

/** The name of the tool program in a command word (`@scope/codex-acp@1.2` names codex-acp). */
const nameOf = (w: string) => basename(w).replace(/@[^@]*$/, "") || basename(w);

/** The tool a command starts, when it is one known to take the key from the environment. */
export function keyToolOf(argv: string[]): KeyTool | undefined {
  const w = argv[programIndex(argv)];
  return w === undefined ? undefined : TOOLS[nameOf(w)];
}

/** What a Codex command starts: the CLI (its words up to the program), or the ACP adapter itself. */
function startsOf(argv: string[]): Starts {
  const i = programIndex(argv);
  const w = argv[i] ?? "";
  return nameOf(w) === "codex-acp"
    ? { kind: "acp", argv }
    : { kind: "cli", command: argv.slice(0, i + 1) };
}

/** `<root>/agent-home/<agent>`, owner-only, made when missing; never a link. */
export function ownFolder(root: string, agent: string): string {
  const homes = join(root, "agent-home");
  const home = join(homes, agent);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const d of [homes, home]) {
    const st = lstatSync(d);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${d} is not a folder`);
    chmodSync(d, 0o700);
  }
  return home;
}

/** The key of Keychain service `service` read with `security`: the value, or why none. */
async function readKey(security: string, service: string): Promise<string | Refused> {
  const q = await runQuiet(
    security,
    ["find-generic-password", "-s", service, "-w"],
    keylessEnv(),
    SECURITY_MS,
  );
  if (q.error !== undefined || q.code !== 0) return { refused: "missing" };
  const key = q.out.endsWith("\n") ? q.out.slice(0, -1) : q.out;
  return key === "" ? { refused: "empty" } : key;
}

/** The environment entries of `tool` with key `key` and own folder `home`. */
function entries(tool: KeyTool, key: string, home: string): [string, string][] {
  return tool === "claude"
    ? [
        ["ANTHROPIC_API_KEY", key],
        ["CLAUDE_CONFIG_DIR", home],
      ]
    : [
        ["CODEX_HOME", home],
        ["OPENAI_API_KEY", key],
        ["CODEX_API_KEY", key],
      ];
}

/**
 * The key agent of catalog agent `agent` with setting `setting`; its own
 * folders are under the worker state folder `root`.
 */
export function keyAgentOf(agent: string, setting: ApiKey, root: string, deps: KeyDeps): KeyAgent {
  const service = setting.keychain;
  const read: string[] = [];
  const no = (why: string): Refused => ({
    refused: `Run refused: ${why} (agent ${agent}, Keychain service ${service}); the machine does not fall back to a login or a key file`,
  });
  /** Everything a Codex start needs before the key is read; why not, if it cannot be had. */
  async function codexReady(argv: string[], home: string): Promise<string | undefined> {
    const starts = startsOf(argv);
    const why =
      (starts.kind === "cli" ? await codexPreflight(starts.command, home) : undefined) ??
      (await takesKey(starts, dirname(home), deps.probeMs));
    if (why !== undefined) return why;
    try {
      removeCredentials(home);
    } catch (e) {
      return `the agent's own folder could not be prepared: ${(e as Error).message}`;
    }
    return undefined;
  }
  return {
    agent,
    service,
    async launch(argv) {
      const off = deps.off?.();
      if (off !== undefined) return no(`the agent is switched off: ${off}`);
      if (!keychainOk(service))
        return no(`the Keychain service does not start with ${KEYCHAIN_PREFIX}`);
      const tool = keyToolOf(argv);
      if (tool === undefined)
        return no(`the agent's program is not known to take the API key from the environment`);
      // The checked configuration is the only one the Run may use: the command must not set the store.
      const override = tool === "codex" ? storeOverride(argv) : undefined;
      if (override !== undefined) return no(override);
      let home: string;
      try {
        home = ownFolder(root, agent);
        if (tool === "codex") {
          writeCodexConfig(home);
          removeCredentials(home);
        }
      } catch (e) {
        return no(`the agent's own folder could not be prepared: ${(e as Error).message}`);
      }
      if (tool === "codex") {
        const why = await codexReady(argv, home);
        if (why !== undefined) return no(why);
      }
      const key = await readKey(deps.programs?.security ?? SECURITY, service);
      if (typeof key !== "string") {
        return no(
          key.refused === "empty"
            ? "the Keychain item holds an empty key"
            : "the Keychain has no readable item for the service",
        );
      }
      registerSecret(key);
      read.push(key);
      return {
        set: entries(tool, key, home),
        home,
        mask: (folders) => {
          maskFiles(folders, key, false);
        },
        after: (folders = []) => {
          const stuck = maskFiles(folders, key, true);
          const found = scanFor(home, key);
          if (found.length === 0 && stuck.length === 0) return undefined;
          const why = maskRegistered(
            found.length > 0
              ? `the CLI wrote the API key to a file in its own folder (${found.slice(0, 5).join(", ")}); the file was deleted`
              : `the API key could not be removed from a file of the Run (${stuck.slice(0, 5).join(", ")})`,
          );
          deps.switchOff(agent, why);
          return why;
        },
      };
    },
    forget() {
      for (const k of read.splice(0)) forgetSecret(k);
    },
  };
}
