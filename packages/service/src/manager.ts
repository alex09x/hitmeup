/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// install, uninstall and status of one user service on macOS (launchd) or
// Linux (systemd --user). Commands go through an injected executor, the home
// directory and platform are injected too, so nothing here has to touch the
// real machine in a test.

import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type ExecResult, type Executor, spawnExecutor } from "./exec.ts";
import { renderPlist } from "./plist.ts";
import { assertSpec, type ServiceSpec } from "./spec.ts";
import { renderUnit } from "./unit.ts";

/** A failure the CLI shows as one line and exits non-zero on. */
export class ServiceError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "ServiceError";
    this.exitCode = exitCode;
  }
}

export interface ServiceJob {
  spec: ServiceSpec;
  /** systemd unit file name, e.g. hmud.service */
  unitName: string;
}

export interface ServiceContext {
  home: string;
  platform: string;
  uid: number;
  exec: Executor;
  /** One output line. */
  print: (line: string) => void;
  /** The pause between two tries of a start; a real pause when absent. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ServiceStatus {
  installed: boolean;
  running: boolean;
  pid?: number;
  lastExitCode?: number;
  jobFile: string;
  logPath: string;
}

export const LINGER_HINT =
  "To keep the service running when you are logged out, run once: loginctl enable-linger $USER";

/** A context for the real machine. */
export function realContext(print: (line: string) => void = console.log): ServiceContext {
  return {
    home: process.env.HOME ?? "",
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    exec: spawnExecutor,
    print,
  };
}

type Kind = "macos" | "linux";

function kindOf(ctx: ServiceContext): Kind {
  if (ctx.platform === "darwin") return "macos";
  if (ctx.platform === "linux") return "linux";
  throw new ServiceError("not supported on this platform");
}

/** Where the job file lives for this platform. */
export function jobFilePath(job: ServiceJob, ctx: ServiceContext): string {
  return kindOf(ctx) === "macos"
    ? join(ctx.home, "Library", "LaunchAgents", `${job.spec.label}.plist`)
    : join(ctx.home, ".config", "systemd", "user", job.unitName);
}

/** True when launchctl says the job is simply not loaded. */
function notLoaded(r: ExecResult): boolean {
  return (
    r.code === 3 ||
    r.code === 113 ||
    /not loaded|no such process|could not find/i.test(`${r.stderr}\n${r.stdout}`)
  );
}

function failed(r: ExecResult, command: string): never {
  const why = (r.stderr || r.stdout).trim();
  throw new ServiceError(`${command} failed (exit ${r.code})${why ? `: ${why}` : ""}`);
}

/** bootout: true when a loaded job was stopped. A job that is not loaded is fine, any other failure stops. */
async function bootout(ctx: ServiceContext, label: string): Promise<boolean> {
  const r = await ctx.exec("launchctl", ["bootout", `gui/${ctx.uid}/${label}`]);
  if (r.code === 0) return true;
  if (!notLoaded(r)) failed(r, "launchctl bootout");
  return false;
}

/** How long a start is tried again after a stop: the job's ExitTimeOut (30 s) and a margin. */
const START_WAIT_MS = 35_000;
const START_EVERY_MS = 250;

/**
 * bootstrap. launchd lets go of a job a moment after its bootout returns, and
 * at the latest when the old process has ended; a bootstrap in that time
 * fails with error 5 and leaves the job stopped. So after a stop (`stopped`)
 * error 5 is tried again for START_WAIT_MS. Any other failure, and error 5
 * when nothing was stopped, is an error at once.
 */
async function bootstrap(ctx: ServiceContext, file: string, stopped: boolean): Promise<void> {
  const args = ["bootstrap", `gui/${ctx.uid}`, file];
  const more = stopped ? Math.ceil(START_WAIT_MS / START_EVERY_MS) : 0;
  for (let i = 0; ; i++) {
    const r = await ctx.exec("launchctl", args);
    if (r.code === 0) return;
    if (r.code !== 5 || i >= more) failed(r, `launchctl ${args.join(" ")}`);
    await (ctx.sleep ?? Bun.sleep)(START_EVERY_MS);
  }
}

async function must(ctx: ServiceContext, command: string, args: string[]): Promise<ExecResult> {
  const r = await ctx.exec(command, args);
  if (r.code !== 0) {
    const why = (r.stderr || r.stdout).trim();
    throw new ServiceError(
      `${command} ${args.join(" ")} failed (exit ${r.code})${why ? `: ${why}` : ""}`,
    );
  }
  return r;
}

const systemctl = (ctx: ServiceContext, ...args: string[]) =>
  must(ctx, "systemctl", ["--user", ...args]);

export async function install(job: ServiceJob, ctx: ServiceContext): Promise<void> {
  const kind = kindOf(ctx);
  assertSpec(job.spec);
  const file = jobFilePath(job, ctx);
  const label = job.spec.label;
  const wasActive =
    kind === "linux" &&
    (await ctx.exec("systemctl", ["--user", "is-active", job.unitName])).code === 0;
  await mkdir(dirname(file), { recursive: true });
  await mkdir(dirname(job.spec.logPath), { recursive: true });
  await writeFile(file, kind === "macos" ? renderPlist(job.spec) : renderUnit(job.spec));
  if (kind === "macos") {
    await bootstrap(ctx, file, await bootout(ctx, label));
  } else {
    await systemctl(ctx, "daemon-reload");
    await systemctl(ctx, "enable", "--now", job.unitName);
    if (wasActive) await systemctl(ctx, "restart", job.unitName);
  }
  ctx.print(`installed ${label}: ${file}`);
  ctx.print(`log: ${job.spec.logPath}`);
  if (kind === "linux") ctx.print(LINGER_HINT);
}

export async function uninstall(job: ServiceJob, ctx: ServiceContext): Promise<void> {
  const kind = kindOf(ctx);
  const file = jobFilePath(job, ctx);
  if (!existsSync(file)) {
    ctx.print(`${job.spec.label} is not installed`);
    return;
  }
  if (kind === "macos") {
    await bootout(ctx, job.spec.label);
    await rm(file, { force: true });
  } else {
    await systemctl(ctx, "disable", "--now", job.unitName);
    await rm(file, { force: true });
    await systemctl(ctx, "daemon-reload");
  }
  ctx.print(`uninstalled ${job.spec.label}`);
}

interface Parsed {
  pid?: number;
  lastExitCode?: number;
}

function intAfter(text: string, pattern: RegExp): number | undefined {
  const m = pattern.exec(text);
  return m?.[1] === undefined ? undefined : Number(m[1]);
}

/** Parses `launchctl print gui/UID/label`. */
export function parseLaunchctl(text: string): Parsed {
  const out: Parsed = {};
  const pid = intAfter(text, /^\s*pid = (\d+)\s*$/m);
  const exit = intAfter(text, /^\s*last exit code = (-?\d+)\s*$/m);
  if (pid !== undefined) out.pid = pid;
  if (exit !== undefined) out.lastExitCode = exit;
  return out;
}

/** Parses `systemctl show` KEY=value lines. */
export function parseSystemctl(text: string): Parsed {
  const out: Parsed = {};
  const pid = intAfter(text, /^MainPID=(\d+)\s*$/m);
  const exit = intAfter(text, /^ExecMainStatus=(-?\d+)\s*$/m);
  if (pid !== undefined && pid > 0) out.pid = pid;
  // Status 0 is "never failed" while a unit runs; show it only once it stopped.
  const active = /^ActiveState=(\w+)/m.exec(text)?.[1];
  if (exit !== undefined && (exit !== 0 || active === "inactive" || active === "failed")) {
    out.lastExitCode = exit;
  }
  return out;
}

function xmlUnescape(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/** The path after `worker service write-log` in a command line: a job whose program writes its log. */
function writerLogPath(args: string[]): string | undefined {
  const i = args.findIndex(
    (a, k) => a === "write-log" && args[k - 1] === "service" && args[k - 2] === "worker",
  );
  return i < 0 ? undefined : args[i + 1];
}

/** The words of a rendered ExecStart line, unquoted and unescaped. */
function unitWords(line: string): string[] {
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
    (m[1] ?? "").replace(/\\(.)/g, "$1").replaceAll("%%", "%").replaceAll("$$", "$"),
  );
}

/**
 * The log path written into an installed job file, or undefined when it has
 * none: an output directive, or else the log writer named in the command.
 */
export function parseLogPath(text: string, kind: Kind): string | undefined {
  if (kind === "macos") {
    const m = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
    if (m?.[1] !== undefined) return xmlUnescape(m[1]);
    const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? "";
    const args = [...block.matchAll(/<string>([^<]*)<\/string>/g)].map((s) =>
      xmlUnescape(s[1] ?? ""),
    );
    return writerLogPath(args);
  }
  const m = /^StandardOutput=append:(.*)$/m.exec(text);
  if (m?.[1] !== undefined) return m[1].replaceAll("%%", "%");
  const exec = /^ExecStart=(.*)$/m.exec(text)?.[1];
  return exec === undefined ? undefined : writerLogPath(unitWords(exec));
}

export async function status(job: ServiceJob, ctx: ServiceContext): Promise<ServiceStatus> {
  const kind = kindOf(ctx);
  const file = jobFilePath(job, ctx);
  const st: ServiceStatus = {
    installed: existsSync(file),
    running: false,
    jobFile: file,
    logPath: job.spec.logPath,
  };
  if (!st.installed) {
    ctx.print(`${job.spec.label}: not installed`);
    return st;
  }
  // The installed job decides where the log is, not the environment of this call.
  const written = parseLogPath(await readFile(file, "utf8").catch(() => ""), kind);
  if (written !== undefined) st.logPath = written;
  const r =
    kind === "macos"
      ? await ctx.exec("launchctl", ["print", `gui/${ctx.uid}/${job.spec.label}`])
      : await ctx.exec("systemctl", [
          "--user",
          "show",
          job.unitName,
          "--property=ActiveState,MainPID,ExecMainStatus",
        ]);
  // Installed but not loaded makes launchctl print fail: not running.
  const parse = kind === "macos" ? parseLaunchctl : parseSystemctl;
  if (r.code !== 0 && !(kind === "macos" && notLoaded(r))) {
    failed(r, kind === "macos" ? "launchctl print" : "systemctl show");
  }
  const parsed: Parsed = r.code === 0 ? parse(r.stdout) : {};
  if (parsed.pid !== undefined) {
    st.running = true;
    st.pid = parsed.pid;
  }
  if (parsed.lastExitCode !== undefined) st.lastExitCode = parsed.lastExitCode;
  ctx.print(`${job.spec.label}: installed (${file})`);
  ctx.print(st.running ? `running: yes (pid ${st.pid})` : "running: no");
  if (st.lastExitCode !== undefined) ctx.print(`last exit code: ${st.lastExitCode}`);
  ctx.print(`log: ${st.logPath}`);
  return st;
}
