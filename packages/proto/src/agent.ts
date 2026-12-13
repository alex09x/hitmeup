/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One agent of a machine's catalog: a provider reached over ACP, its launch
// command and its models (crates/hitmeup-proto/src/agent.rs). Data only; the
// server checks bounds and the machine decides what runs. No keys, logins,
// environment or shell.

import { createHash } from "node:crypto";
import { z } from "zod";
import { AgentModelShape, modelError } from "./agent-model.ts";
import { keyValue, secretName } from "./agent-secret.ts";
import { DESCRIPTION_MAX, textLine } from "./agent-text.ts";
import { label } from "./worker.ts";

export const AGENTS_MAX = 32;
export const MODELS_MAX = 128;
export const ARGS_MAX = 32;
export const ARG_MAX = 256;
export const PROGRAM_MAX = 512;

export const Protocol = z.enum(["acp"]);
/** An effort level an agent may be asked for; nothing else exists. */
export const Effort = z.enum(["low", "medium", "high"]);
export type Effort = z.infer<typeof Effort>;

/** Why an argument with a credential is refused; the page shows it as it is. */
export const CREDENTIAL =
  "An argument is an option that says key, token, secret, password, credential, auth or bearer, or it looks like a key. Each agent signs in itself on the machine: no credential goes in a command.";
/** Why a name is refused; the page checks the same rule before it sends. */
export const NAME =
  "The agent name is a short label of letters, digits, dots, dashes and underscores, and not `.` or `..`.";

/** An agent name: a label that is one path segment as it is (not `.` or `..`). */
export function agentName(name: string): boolean {
  return label(name) && name !== "." && name !== "..";
}

/** Letters, digits and `-_./:=@+,%`: no shell syntax, quoting or whitespace. */
const plain = (s: string) => /^[A-Za-z0-9\-_./:=@+,%]*$/.test(s);

const envAssignment = (arg: string) => {
  const i = arg.indexOf("=");
  if (i < 0) return false;
  const n = arg.slice(0, i);
  return n !== "" && !/^[0-9]/.test(n) && /^[A-Za-z0-9_]+$/.test(n);
};

/** A flag that passes environment variables on (`--env`, `-e`, `--environment`). */
const envFlag = (name: string) => {
  const n = name.toLowerCase();
  return n === "-e" || n.replace(/^-+/, "").includes("env");
};

const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "csh",
  "tcsh",
  "busybox",
  "env",
  "sudo",
  "doas",
  "xargs",
  "nohup",
  "eval",
  "exec",
  "command",
  "cmd",
  "powershell",
  "pwsh",
]);

/** Shells and launchers that run another command line. */
const shellProgram = (program: string) => {
  const base = (program.split("/").pop() ?? program).toLowerCase();
  return SHELLS.has(base.endsWith(".exe") ? base.slice(0, -4) : base);
};

const encoder = new TextEncoder();
const bytes = (s: string) => encoder.encode(s).length;

/** A program path on the machine and its plain arguments, nothing else. */
export const Command = z.strictObject({
  program: z.string(),
  args: z.array(z.string()).default(() => []),
});
export type Command = z.infer<typeof Command>;

/** The first rule `c` breaks, in the Rust order and words; undefined if none. */
export function commandError(c: Command): string | undefined {
  const p = c.program;
  if (p === "" || bytes(p) > PROGRAM_MAX || !plain(p) || p.includes("=")) {
    return "The program is a path without spaces, shell syntax or assignments.";
  }
  if (shellProgram(p)) return "The program is not a shell or a launcher of other commands.";
  if (p.split("/").includes("..")) return "The program path has no `..`.";
  if (c.args.length > ARGS_MAX) return "Too many arguments.";
  for (const a of c.args) {
    // A blank argument is valid: it is passed on as it is, no shell.
    if (bytes(a) > ARG_MAX || !plain(a)) {
      return "An argument is plain text without shell syntax or spaces.";
    }
    if (envAssignment(a)) return "Environment assignments are not allowed.";
    const eq = a.indexOf("=");
    const [name, value] = eq < 0 ? [a, ""] : [a.slice(0, eq), a.slice(eq + 1)];
    if (value.includes("=") || envFlag(name)) return "Environment assignments are not allowed.";
    if (secretName(name) || keyValue(a) || keyValue(value)) return CREDENTIAL;
  }
  return undefined;
}

/**
 * Hex SHA-256 of the agent name and the exact command, each part after its
 * length as 8 big-endian bytes: the approval on a machine is keyed by it, so
 * any change needs a new approval. The same digest as the Rust one.
 */
export function commandDigest(c: Command, name: string): string {
  const h = createHash("sha256");
  for (const part of [name, c.program, ...c.args]) {
    const b = encoder.encode(part);
    const len = Buffer.alloc(8);
    len.writeBigUInt64BE(BigInt(b.length));
    h.update(len);
    h.update(b);
  }
  return h.digest("hex");
}

/** Efforts are a set: no repeats. */
export const effortsOk = (e: readonly Effort[]) =>
  e.length <= 3 && e.every((x, i) => !e.slice(0, i).includes(x));

/** The Keychain services an API key agent may name start with this. */
export const KEYCHAIN_PREFIX = "hitmeup-";
export const BUDGET_DEFAULT_USD = 200;
export const BUDGET_MAX_USD = 100000;

/** An agent that runs on an API key: where the key is (never the key) and its dollar budget. */
export const ApiKey = z.strictObject({
  /** The macOS Keychain service name of the key. */
  keychain: z.string(),
  budget_usd: z.number().default(BUDGET_DEFAULT_USD),
  /** When the bonus credit ends, unix seconds. */
  expires_at: z.number().optional(),
});
export type ApiKey = z.infer<typeof ApiKey>;

/** A Keychain service name: a label that starts with `hitmeup-`. */
export const keychainOk = (s: string) => label(s) && s.startsWith(KEYCHAIN_PREFIX);

/** The first rule `k` breaks, in plain words; undefined if none. */
export function apiKeyError(k: ApiKey): string | undefined {
  if (!keychainOk(k.keychain)) {
    return `The Keychain service is a short label that starts with \`${KEYCHAIN_PREFIX}\`.`;
  }
  if (!Number.isFinite(k.budget_usd) || k.budget_usd <= 0 || k.budget_usd > BUDGET_MAX_USD) {
    return `The budget is a number of dollars above 0 and at most ${BUDGET_MAX_USD}.`;
  }
  if (k.expires_at !== undefined && !(Number.isInteger(k.expires_at) && k.expires_at > 0)) {
    return "The expiry is a positive whole number of seconds since 1970.";
  }
  return undefined;
}

export const AgentShape = z.strictObject({
  name: z.string(),
  command: Command,
  protocol: Protocol,
  /** Model family: anthropic, openai, google... */
  family: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  /** 0..1: the weekly share left under which the agent is not chosen. */
  weekly_threshold: z.number().optional(),
  /** The review floor, defaulting to the agent’s weekly threshold. */
  review_weekly_threshold: z.number().optional(),
  /** An enabled id among `models`, used when Jev does not answer. */
  fallback_model: z.string().optional(),
  /** Order in the list; it matters only without Jev. */
  position: z.number().int().min(0),
  models: z.array(AgentModelShape).default(() => []),
  /** The efforts switched on; written even when none is. */
  efforts: z.array(Effort).default(() => []),
  /** Runs on an API key with a dollar budget; not part of the command digest. */
  api_key: ApiKey.optional(),
});
export type Agent = z.infer<typeof AgentShape>;

/** The first rule `a` breaks, in the Rust order and words; undefined if none. */
export function agentError(a: Agent): string | undefined {
  if (!agentName(a.name)) return NAME;
  const c = commandError(a.command);
  if (c) return c;
  if (!label(a.family)) return "The family is a short label.";
  if (a.description.trim() === "" || !textLine(a.description, DESCRIPTION_MAX)) {
    return "The description is one line of at most 500 characters.";
  }
  const t = a.weekly_threshold;
  if (t !== undefined && (!Number.isFinite(t) || t < 0 || t > 1)) {
    return "The weekly threshold is between 0 and 1.";
  }
  const review = a.review_weekly_threshold;
  if (review !== undefined && (!Number.isFinite(review) || review < 0 || review > 1))
    return "The review weekly threshold is between 0 and 1.";
  if (a.position > 1000) return "The position is at most 1000.";
  if (!effortsOk(a.efforts)) return "Each effort is listed once.";
  if (a.models.length > MODELS_MAX) return "Too many models.";
  for (const [i, m] of a.models.entries()) {
    const e = modelError(m);
    if (e) return e;
    if (a.models.slice(0, i).some((o) => o.id === m.id)) return "A model is listed once.";
  }
  if (a.api_key !== undefined) {
    const k = apiKeyError(a.api_key);
    if (k) return k;
  }
  const f = a.fallback_model;
  if (f !== undefined && !a.models.some((m) => m.enabled && m.id === f)) {
    return "The fallback model is an enabled model of the agent.";
  }
  return undefined;
}

/** A checked agent: the shape, then the rules, the first broken one as the message. */
export const Agent = AgentShape.superRefine((a, ctx) => {
  const e = agentError(a);
  if (e) ctx.addIssue({ code: "custom", message: e });
});
