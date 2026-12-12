/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The own CODEX_HOME of a Codex agent that runs on an API key, prepared before
// every launch so that the key can reach no file: the machine's config.toml
// with the ephemeral credential store (written anew each time, so an edit or
// a leftover cannot change it), no credential file left in the folder, and a
// preflight that the installed Codex loads that configuration. The preflight
// runs without any key in its environment; `codex login status` loads the
// configuration and exits with an error on a store it does not know.

import { spawn } from "node:child_process";
import { lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { childEnv } from "./host-run.ts";

/** The configuration the machine writes: credentials are kept in memory only. */
export const CODEX_CONFIG = 'cli_auth_credentials_store = "ephemeral"\n';
export const CONFIG_FILE = "config.toml";
/** The variables that carry a key; none of them reaches a preflight. */
export const KEY_VARS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"] as const;
/** The agents' own folders, set only for the agent of a Run. */
export const HOME_VARS = ["CODEX_HOME", "CLAUDE_CONFIG_DIR"] as const;
/** A file of the folder that may hold a credential: removed before every launch. */
const CREDENTIAL = /auth|credential|token|keyring|secret/i;
const PREFLIGHT_MS = 30_000;
/** The error a helper program gets when it did not end in time. */
export const TIMED_OUT = "it did not end in time";
/** The most bytes kept of a helper program's output. */
const MAX_OUTPUT = 64 * 1024;

/** How a helper program ended: its exit status, its outputs, or why it did not run. */
export interface Quiet {
  code: number | null;
  out: string;
  err: string;
  error?: string;
}

/** Run `program` with `args` and exactly `env`; its outputs stay in memory and are never logged. */
export function runQuiet(
  program: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<Quiet> {
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (q: Quiet) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(q);
    };
    const text = (b: Buffer[]) => Buffer.concat(b).toString("utf8");
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return finish({ code: null, out: "", err: "", error: (e as Error).message });
    }
    const keep = (into: Buffer[]) => (b: Buffer) => {
      if (size + b.length <= MAX_OUTPUT) into.push(b);
      size += b.length;
    };
    child.stdout?.on("data", keep(out));
    child.stderr?.on("data", keep(err));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, out: text(out), err: text(err), error: TIMED_OUT });
    }, timeoutMs);
    child.on("error", (e) => finish({ code: null, out: "", err: "", error: e.message }));
    child.on("close", (code) => finish({ code, out: text(out), err: text(err) }));
  });
}

/** Write the machine's config.toml in `home`, replacing whatever is there (a file, a link, a folder). */
export function writeCodexConfig(home: string): void {
  const path = join(home, CONFIG_FILE);
  const tmp = join(home, `.${CONFIG_FILE}.${process.pid}.tmp`);
  rmSync(tmp, { recursive: true, force: true });
  writeFileSync(tmp, CODEX_CONFIG, { mode: 0o600, flag: "wx" });
  let folder = false;
  try {
    folder = lstatSync(path).isDirectory();
  } catch {
    // None yet.
  }
  if (folder) rmSync(path, { recursive: true, force: true });
  // A rename replaces a link itself, never the file it points to.
  renameSync(tmp, path);
}

/** Remove every file of `home` that may hold a credential (auth.json and the like); their names. */
export function removeCredentials(home: string): string[] {
  const gone: string[] = [];
  for (const name of readdirSync(home)) {
    if (name === CONFIG_FILE || !CREDENTIAL.test(name)) continue;
    rmSync(join(home, name), { recursive: true, force: true });
    gone.push(name);
  }
  return gone;
}

const STORE = "cli_auth_credentials_store";

/**
 * The words of `argv` that set a Codex configuration value (`-c key=value`,
 * `--config key=value`, `-ckey=value`, `--config=key=value`), not the prompt
 * that may be its last argument.
 */
function overrides(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const w = argv[i] ?? "";
    if (w === "-c" || w === "--config") out.push(argv[++i] ?? "");
    else if (w.startsWith("--config=")) out.push(w.slice("--config=".length));
    else if (/^-c.+=/.test(w)) out.push(w.slice(2));
  }
  return out;
}

/**
 * Why the command `argv` may not start with the machine's configuration: it
 * sets the credential store itself (a store other than ephemeral would let the
 * key reach a file whatever the checked config.toml says). Undefined when it
 * does not. The checked configuration is the only one the Run may use.
 */
export function storeOverride(argv: string[]): string | undefined {
  for (const o of overrides(argv)) {
    if (!o.includes(STORE)) continue;
    const value = o.slice(o.indexOf("=") + 1).replace(/^[\s"']+|[\s"']+$/g, "");
    if (o.trim().startsWith(STORE) && o.includes("=") && value === "ephemeral") continue;
    return `the agent's command sets the Codex credential store (${STORE}); the machine alone sets it, to ephemeral`;
  }
  return undefined;
}

/** The environment of a helper program: the user's, without any key or agent folder. */
export function keylessEnv(): Record<string, string> {
  const env = childEnv();
  for (const k of [...KEY_VARS, ...HOME_VARS]) delete env[k];
  return env;
}

const firstLine = (s: string) => s.trim().split("\n")[0]?.trim() ?? "";

/**
 * Whether the Codex `codex` loads the configuration of `home`, asked without a
 * key: undefined when it does, else why not. A stored login there is a
 * refusal too: the agent runs only on the key from the environment.
 */
export async function codexPreflight(command: string[], home: string): Promise<string | undefined> {
  const [codex = "codex", ...lead] = command;
  const env = { ...keylessEnv(), CODEX_HOME: home };
  const q = await runQuiet(codex, [...lead, "login", "status"], env, PREFLIGHT_MS);
  if (q.error !== undefined)
    return `the Codex preflight (${codex} login status) failed: ${q.error}`;
  const said = `${q.out}\n${q.err}`;
  if (/error/i.test(said)) {
    return `Codex does not accept the credential store set to ephemeral in the agent's CODEX_HOME: ${[...firstLine(q.err || q.out)].slice(0, 300).join("")}`;
  }
  if (/not logged in/i.test(said)) return undefined;
  if (q.code === 0) {
    return "the Codex preflight found a stored login in the agent's CODEX_HOME, and the agent runs only on the key from the environment";
  }
  return `the Codex preflight (${codex} login status) ended with status ${q.code}`;
}
