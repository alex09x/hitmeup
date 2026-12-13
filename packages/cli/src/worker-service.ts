/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker service install | uninstall | status`: the worker as a user
// service (launchd agent on macOS, systemd user unit on Linux). The job runs
// this same executable with `worker run`. One worker service per user is
// supported: the label and unit name are fixed, so installing from another
// HMU_CONFIG_DIR replaces the job, it does not add a second one.

import { resolve } from "node:path";
import {
  install,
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
import { type Env, EXIT_ERROR } from "./env.ts";
import { Failure } from "./failure.ts";
import { writeWorkerLog } from "./worker-log-writer.ts";

export const WORKER_LABEL = "sh.hitmeup.worker";
export const WORKER_UNIT = "hmu-worker.service";
export const WORKER_LOG = "worker.log";

/** What the service layer is given; tests replace both. */
export interface WorkerServiceDeps {
  context?: () => ServiceContext;
  /** The executable and its leading arguments, before `worker run`. */
  target?: () => string[];
}

/** The job: this executable running `worker run` under the log writer, which appends to the log in the config directory. */
export function workerJob(env: Env, target: string[] = resolveRunTarget()): ServiceJob {
  const logPath = resolve(env.configDir, WORKER_LOG);
  const vars = { PATH: env.var("PATH"), HMU_CONFIG_DIR: env.var("HMU_CONFIG_DIR") };
  return {
    unitName: WORKER_UNIT,
    spec: {
      label: WORKER_LABEL,
      programArguments: [
        ...target,
        "worker",
        "service",
        "write-log",
        logPath,
        ...target,
        "worker",
        "run",
      ],
      environment: serviceEnvironment(vars),
      logPath,
      logByProgram: true,
      description: "hitmeup worker",
    },
  };
}

async function guard(act: () => Promise<unknown>): Promise<void> {
  try {
    await act();
  } catch (e) {
    if (e instanceof ServiceError) throw new Failure(EXIT_ERROR, e.message, "service_error");
    throw e;
  }
}

/** Add `service install | uninstall | status` to the `worker` command. */
export function workerServiceCommands(
  worker: Command,
  env: Env,
  deps: WorkerServiceDeps = {},
): void {
  const context = deps.context ?? (() => realContext((line) => env.out(`${line}\n`)));
  const job = () => workerJob(env, deps.target?.());
  const service = worker
    .command("service")
    .description("run the worker as a service of this user: starts at login, restarts on a crash");
  service
    .command("write-log <path> <command> [args...]")
    .description("append command output to a log; SIGUSR1 reopens it")
    .allowUnknownOption()
    .action(async (path: string, command: string, args: string[]) => {
      process.exitCode = await writeWorkerLog(path, [command, ...(args ?? [])]);
    });
  service
    .command("install")
    .description("install the service and start it; running it again rewrites and restarts it")
    .action(() => guard(() => install(job(), context())));
  service
    .command("uninstall")
    .description("stop the service and remove it")
    .action(() => guard(() => uninstall(job(), context())));
  service
    .command("status")
    .description("whether the service is installed and running, its last exit code and log file")
    .action(() => guard(() => status(job(), context())));
}
