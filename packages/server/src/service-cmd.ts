/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmud service install [--config PATH] | uninstall | status`: the server as a
// user service (launchd or systemd), through the shared service manager.

import { join, resolve } from "node:path";
import {
  install,
  jobFilePath,
  realContext,
  resolveRunTarget,
  type ServiceContext,
  ServiceError,
  type ServiceJob,
  serviceEnvironment,
  status,
  uninstall,
} from "@hitmeup/service";
import type { Command } from "commander";
import { loadConfig } from "./config.ts";
import { splitListen } from "./listen.ts";
import { readInstalled } from "./service-installed.ts";

export const SERVER_LABEL = "sh.hitmeup.hmud";
export const SERVER_UNIT = "hmud.service";
const HEALTH_TIMEOUT_MS = 2000;

/** What a run of the command may swap out: the machine and the health probe. */
export interface ServiceDeps {
  ctx: ServiceContext;
  /** The command that starts hmud: executable first, no subcommand. */
  target: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  fetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
}

export function realDeps(): ServiceDeps {
  return {
    ctx: realContext(),
    target: resolveRunTarget(),
    env: process.env,
    cwd: process.cwd(),
    fetch: (url, init) => fetch(url, init),
  };
}

/** The service gets no HMUD_* variables, so its config is read without them. */
const noEnv = (): undefined => undefined;

/**
 * The job: `serve --config <abs>` (no flag without a config), started in the
 * directory of the install so relative paths of the config mean the same
 * thing as for `hmud init`; the log goes in the data area.
 */
export function serverJob(
  config: string | undefined,
  deps: ServiceDeps,
  runCwd: string = deps.cwd,
): ServiceJob {
  const abs = config === undefined ? undefined : resolve(deps.cwd, config);
  const c = loadConfig(abs ?? null, noEnv);
  return {
    unitName: SERVER_UNIT,
    spec: {
      label: SERVER_LABEL,
      description: "hitmeup server (hmud)",
      programArguments: [...deps.target, "serve", ...(abs === undefined ? [] : ["--config", abs])],
      workingDirectory: runCwd,
      environment: serviceEnvironment(deps.env, runCwd),
      logPath: join(resolve(runCwd, c.data_dir), "hmud.log"),
    },
  };
}

/** The job as installed, for status: its config and directory read back. */
function currentJob(config: string | undefined, deps: ServiceDeps): ServiceJob {
  const base = serverJob(undefined, deps);
  const found = readInstalled(jobFilePath(base, deps.ctx));
  const cwd = found.cwd ?? deps.cwd;
  return serverJob(config ?? found.config, deps, cwd);
}

/** The job to remove: only its identity counts, so a lost config cannot block it. */
function identityJob(deps: ServiceDeps): ServiceJob {
  return {
    unitName: SERVER_UNIT,
    spec: {
      label: SERVER_LABEL,
      programArguments: deps.target,
      environment: serviceEnvironment(deps.env, deps.cwd),
      logPath: join(deps.cwd, "hmud.log"),
    },
  };
}

/** The URL /healthz is asked at, from the listen address of the config. */
export function healthUrl(listen: string): string {
  const { hostname, port } = splitListen(listen);
  const any = hostname === "0.0.0.0" || hostname === "::" || hostname === "";
  const host = any ? "127.0.0.1" : hostname;
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}/healthz`;
}

/** True when the server answers /healthz with a 2xx within a short time. */
export async function probeHealth(url: string, deps: ServiceDeps): Promise<boolean> {
  try {
    const r = await deps.fetch(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    return r.ok;
  } catch {
    return false;
  }
}

export async function runService(
  action: "install" | "uninstall" | "status",
  config: string | undefined,
  deps: ServiceDeps,
): Promise<void> {
  if (action === "install") return install(serverJob(config, deps), deps.ctx);
  if (action === "uninstall") return uninstall(identityJob(deps), deps.ctx);
  const job = currentJob(config, deps);
  await status(job, deps.ctx);
  const at = job.spec.programArguments.indexOf("--config");
  const path = at < 0 ? null : (job.spec.programArguments[at + 1] ?? null);
  const ok = await probeHealth(healthUrl(loadConfig(path, noEnv).listen), deps);
  deps.ctx.print(`healthz: ${ok ? "responding" : "not responding"}`);
}

export function registerService(program: Command, make: () => ServiceDeps = realDeps): void {
  const svc = program.command("service").description("Run hmud as a user service.");
  const run = (action: "install" | "uninstall" | "status") => async (o: { config?: string }) => {
    try {
      await runService(action, o.config, make());
    } catch (e) {
      console.error(`hmud: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(e instanceof ServiceError ? e.exitCode : 1);
    }
  };
  svc
    .command("install")
    .description("Install and start the service (rewrites and restarts an installed one).")
    .option("--config <path>", "YAML config file the service serves with")
    .action(run("install"));
  svc
    .command("uninstall")
    .description("Stop and remove the service.")
    .option("--config <path>", "YAML config file (for the data directory)")
    .action(run("uninstall"));
  svc
    .command("status")
    .description("Show whether the service is installed and running, and whether /healthz answers.")
    .option("--config <path>", "YAML config file (for the listen address)")
    .action(run("status"));
}
