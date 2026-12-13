/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker service`: the job it builds and the three commands, run with a
// fake executor and a temporary home; no real job is installed.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { renderPlist, renderUnit, type ServiceContext } from "@hitmeup/service";
import { Command } from "commander";
import { type Env, run } from "../src/index.ts";
import { workerJob, workerServiceCommands } from "../src/worker-service.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hmu-wsvc-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function envWith(vars: Record<string, string>, out: string[] = []): Env {
  return {
    configDir: vars.HMU_CONFIG_DIR ?? join(home, ".config", "hmu"),
    out: (t) => out.push(t),
    err: () => {},
    write: () => {},
    var: (k) => vars[k],
    openUrl: () => false,
    sleep: async () => {},
    hostname: "test",
    prompt: () => undefined,
    now: () => 0,
  };
}

function fake(platform: string, out: string[], replies: Record<string, string> = {}) {
  const calls: string[] = [];
  const ctx: ServiceContext = {
    home,
    platform,
    uid: 501,
    print: (l) => out.push(`${l}\n`),
    exec: async (c, a) => {
      const line = [c, ...a].join(" ");
      calls.push(line);
      const key = Object.keys(replies).find((k) => line.includes(k));
      return { code: 0, stdout: key ? (replies[key] ?? "") : "", stderr: "" };
    },
  };
  return { ctx, calls };
}

async function service(args: string[], env: Env, ctx: ServiceContext, target = ["/opt/hmu"]) {
  const root = new Command().exitOverride();
  const worker = root.command("worker");
  workerServiceCommands(worker, env, { context: () => ctx, target: () => target });
  await root.parseAsync(["worker", "service", ...args], { from: "user" });
}

describe("workerJob", () => {
  test("runs the executable with worker run; PATH only when HMU_CONFIG_DIR is unset", () => {
    const job = workerJob(envWith({ PATH: "/usr/bin:/bin", TOKEN: "secret" }), ["/opt/hmu"]);
    expect(job.spec.label).toBe("sh.hitmeup.worker");
    expect(job.unitName).toBe("hmu-worker.service");
    const log = join(home, ".config", "hmu", "worker.log");
    expect(job.spec.programArguments).toEqual([
      "/opt/hmu",
      "worker",
      "service",
      "write-log",
      log,
      "/opt/hmu",
      "worker",
      "run",
    ]);
    expect(job.spec.environment).toEqual({ PATH: "/usr/bin:/bin" });
    expect(job.spec.logPath).toBe(log);
    expect(job.spec.logByProgram).toBe(true);
  });

  test("HMU_CONFIG_DIR is carried when set, and the log lives in it", () => {
    const dir = join(home, "cfg");
    const job = workerJob(envWith({ PATH: "/usr/bin", HMU_CONFIG_DIR: dir }), ["/bun", "/m.ts"]);
    expect(job.spec.programArguments.slice(0, 4)).toEqual(["/bun", "/m.ts", "worker", "service"]);
    expect(job.spec.programArguments.slice(-4)).toEqual(["/bun", "/m.ts", "worker", "run"]);
    expect(job.spec.environment).toEqual({ PATH: "/usr/bin", HMU_CONFIG_DIR: dir });
    expect(job.spec.logPath).toBe(join(dir, "worker.log"));
  });

  test("a relative config directory gives an absolute log path", () => {
    const job = workerJob(envWith({ PATH: "/usr/bin", HMU_CONFIG_DIR: "rel/cfg" }), ["/opt/hmu"]);
    expect(job.spec.logPath.startsWith("/")).toBe(true);
    expect(job.spec.environment.HMU_CONFIG_DIR?.startsWith("/")).toBe(true);
  });
});

describe("hmu worker service", () => {
  test("install on macOS writes the plist and bootstraps it", async () => {
    const out: string[] = [];
    const { ctx, calls } = fake("darwin", out);
    const env = envWith({ PATH: "/usr/bin", HMU_CONFIG_DIR: join(home, "cfg") }, out);
    await service(["install"], env, ctx);
    const plist = join(home, "Library/LaunchAgents/sh.hitmeup.worker.plist");
    const text = readFileSync(plist, "utf8");
    expect(text).toContain("<string>sh.hitmeup.worker</string>");
    expect(text).toContain("<string>worker</string>");
    expect(text).toContain("<string>write-log</string>");
    expect(text).toContain(`<string>${join(home, "cfg", "worker.log")}</string>`);
    const strings = (text.match(/<string>[^<]*<\/string>/g) ?? []).map((s) => s.slice(8, -9));
    const at = strings.indexOf("write-log");
    expect(strings.slice(at - 3, at + 5)).toEqual([
      "/opt/hmu",
      "worker",
      "service",
      "write-log",
      join(home, "cfg", "worker.log"),
      "/opt/hmu",
      "worker",
      "run",
    ]);
    expect(text).not.toContain("StandardOutPath");
    expect(text).not.toContain("StandardErrorPath");
    expect(text).toContain("HMU_CONFIG_DIR");
    expect(calls).toContain(`launchctl bootstrap gui/501 ${plist}`);
    expect(out.join("")).toContain(join(home, "cfg", "worker.log"));
  });

  test("install on macOS without HMU_CONFIG_DIR leaves it out of the plist", async () => {
    const { ctx } = fake("darwin", []);
    await service(["install"], envWith({ PATH: "/usr/bin" }), ctx);
    const text = readFileSync(join(home, "Library/LaunchAgents/sh.hitmeup.worker.plist"), "utf8");
    expect(text).not.toContain("HMU_CONFIG_DIR");
    expect(text).toContain("<key>PATH</key>");
  });

  test("install on Linux writes hmu-worker.service and enables it", async () => {
    const { ctx, calls } = fake("linux", []);
    await service(["install"], envWith({ PATH: "/usr/bin" }), ctx);
    const unit = readFileSync(join(home, ".config/systemd/user/hmu-worker.service"), "utf8");
    const log = join(home, ".config", "hmu", "worker.log");
    expect(unit).toContain(
      `ExecStart="/opt/hmu" "worker" "service" "write-log" "${log}" "/opt/hmu" "worker" "run"`,
    );
    expect(unit).not.toContain("StandardOutput");
    expect(unit).not.toContain("StandardError");
    expect(calls).toContain("systemctl --user enable --now hmu-worker.service");
  });

  test("uninstall removes the job through the manager", async () => {
    const { ctx, calls } = fake("darwin", []);
    const env = envWith({ PATH: "/usr/bin" });
    await service(["install"], env, ctx);
    calls.length = 0;
    await service(["uninstall"], env, ctx);
    expect(calls).toEqual(["launchctl bootout gui/501/sh.hitmeup.worker"]);
    expect(existsSync(join(home, "Library/LaunchAgents/sh.hitmeup.worker.plist"))).toBe(false);
  });

  test("uninstall with nothing installed says so", async () => {
    const out: string[] = [];
    const { ctx, calls } = fake("darwin", out);
    await service(["uninstall"], envWith({ PATH: "/usr/bin" }, out), ctx);
    expect(out.join("")).toContain("sh.hitmeup.worker is not installed");
    expect(calls).toEqual([]);
  });

  test("status shows running, pid and the absolute log path", async () => {
    const out: string[] = [];
    const { ctx, calls } = fake("darwin", out, {
      "launchctl print": "\tpid = 4242\n\tlast exit code = 0\n",
    });
    const env = envWith({ PATH: "/usr/bin" }, out);
    await service(["install"], env, ctx);
    out.length = 0;
    await service(["status"], env, ctx);
    expect(calls).toContain("launchctl print gui/501/sh.hitmeup.worker");
    const text = out.join("");
    expect(text).toContain("running: yes (pid 4242)");
    expect(text).toContain(`log: ${join(home, ".config", "hmu", "worker.log")}`);
  });

  test("status reports the installed job's log even from another HMU_CONFIG_DIR", async () => {
    for (const platform of ["darwin", "linux"]) {
      const out: string[] = [];
      const { ctx } = fake(platform, out);
      const first = join(home, "cfg one & <two>");
      await service(["install"], envWith({ PATH: "/usr/bin", HMU_CONFIG_DIR: first }, out), ctx);
      out.length = 0;
      const other = envWith({ PATH: "/usr/bin", HMU_CONFIG_DIR: join(home, "other") }, out);
      await service(["status"], other, ctx);
      expect(out.join("")).toContain(`log: ${join(first, "worker.log")}`);
      expect(out.join("")).not.toContain(join(home, "other"));
    }
  });

  test("status reads the log path of a previous direct-output definition", async () => {
    for (const platform of ["darwin", "linux"]) {
      const out: string[] = [];
      const { ctx } = fake(platform, out);
      const old = join(home, "old cfg", "worker.log");
      const spec = {
        label: "sh.hitmeup.worker",
        programArguments: ["/opt/hmu", "worker", "run"],
        environment: { PATH: "/usr/bin" },
        logPath: old,
      };
      const file =
        platform === "darwin"
          ? join(home, "Library/LaunchAgents/sh.hitmeup.worker.plist")
          : join(home, ".config/systemd/user/hmu-worker.service");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, platform === "darwin" ? renderPlist(spec) : renderUnit(spec));
      const other = envWith({ PATH: "/usr/bin", HMU_CONFIG_DIR: join(home, "x") }, out);
      await service(["status"], other, ctx);
      expect(out.join("")).toContain(`log: ${old}`);
    }
  });

  test("install reports the configured log path on both platforms", async () => {
    for (const platform of ["darwin", "linux"]) {
      const out: string[] = [];
      const { ctx } = fake(platform, out);
      const dir = join(home, "cfg-report");
      await service(["install"], envWith({ PATH: "/usr/bin", HMU_CONFIG_DIR: dir }, out), ctx);
      expect(out.join("")).toContain(`log: ${join(dir, "worker.log")}`);
    }
  });

  test("status when nothing is installed exits 0 and says so", async () => {
    const out: string[] = [];
    const { ctx } = fake("linux", out);
    await service(["status"], envWith({ PATH: "/usr/bin" }, out), ctx);
    expect(out.join("")).toContain("not installed");
  });

  test("an unsupported platform is a failure", async () => {
    const { ctx } = fake("win32", []);
    await expect(service(["status"], envWith({ PATH: "/usr/bin" }), ctx)).rejects.toThrow(
      "not supported on this platform",
    );
  });

  test("the commands are part of hmu worker", async () => {
    const out: string[] = [];
    const code = await run(["worker", "service", "--help"], envWith({}, out));
    expect(code).toBe(0);
  });
});
