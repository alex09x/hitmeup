/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExecResult,
  install,
  type ServiceContext,
  type ServiceJob,
  status,
  uninstall,
} from "../src/index.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "svc-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const job = (): ServiceJob => ({
  unitName: "hmud.service",
  spec: {
    label: "sh.hitmeup.hmud",
    programArguments: ["/usr/local/bin/hmud", "serve"],
    environment: { PATH: "/usr/bin" },
    logPath: join(home, "data", "hmud.log"),
  },
});

type Reply = Partial<ExecResult>;

/** A machine whose commands answer `replies`: a list is answered in its order, its last entry again after that. */
function fake(platform: string, replies: Record<string, Reply | Reply[]> = {}) {
  const calls: string[] = [];
  const lines: string[] = [];
  const pauses: number[] = [];
  const asked: Record<string, number> = {};
  const ctx: ServiceContext = {
    home,
    platform,
    uid: 501,
    print: (l) => lines.push(l),
    sleep: async (ms) => {
      pauses.push(ms);
    },
    exec: async (c, a) => {
      const line = [c, ...a].join(" ");
      calls.push(line);
      const key = Object.keys(replies).find((k) => line.includes(k));
      if (key === undefined) return { code: 0, stdout: "", stderr: "" };
      const reply = replies[key];
      const n = (asked[key] ?? 0) + 1;
      asked[key] = n;
      const one = Array.isArray(reply) ? reply[Math.min(n, reply.length) - 1] : reply;
      return { code: 0, stdout: "", stderr: "", ...one };
    },
  };
  return { ctx, calls, lines, pauses };
}

const plist = () => join(home, "Library/LaunchAgents/sh.hitmeup.hmud.plist");
const unit = () => join(home, ".config/systemd/user/hmud.service");

describe("install", () => {
  test("macOS writes the plist, boots out, bootstraps", async () => {
    const { ctx, calls } = fake("darwin", {
      bootout: { code: 3, stderr: "Boot-out failed: not loaded" },
    });
    await install(job(), ctx);
    expect(readFileSync(plist(), "utf8")).toContain("<string>sh.hitmeup.hmud</string>");
    expect(calls).toEqual([
      "launchctl bootout gui/501/sh.hitmeup.hmud",
      `launchctl bootstrap gui/501 ${plist()}`,
    ]);
  });

  test("Linux writes the unit, reloads, enables, one linger hint", async () => {
    const { ctx, calls, lines } = fake("linux", { "is-active": { code: 3, stdout: "inactive" } });
    await install(job(), ctx);
    expect(readFileSync(unit(), "utf8")).toContain("Restart=always");
    expect(calls).toEqual([
      "systemctl --user is-active hmud.service",
      "systemctl --user daemon-reload",
      "systemctl --user enable --now hmud.service",
    ]);
    expect(lines.filter((l) => l.includes("loginctl enable-linger"))).toHaveLength(1);
  });

  test("a second install on Linux rewrites and restarts", async () => {
    await install(job(), fake("linux", { "is-active": { code: 3 } }).ctx);
    writeFileSync(unit(), "stale");
    const { ctx, calls } = fake("linux");
    await install(job(), ctx);
    expect(readFileSync(unit(), "utf8")).not.toBe("stale");
    expect(calls).toEqual([
      "systemctl --user is-active hmud.service",
      "systemctl --user daemon-reload",
      "systemctl --user enable --now hmud.service",
      "systemctl --user restart hmud.service",
    ]);
  });

  test("a second install on macOS rewrites and reboots the job", async () => {
    await install(job(), fake("darwin").ctx);
    writeFileSync(plist(), "stale");
    const { ctx, calls } = fake("darwin");
    await install(job(), ctx);
    expect(readFileSync(plist(), "utf8")).not.toBe("stale");
    expect(calls).toEqual([
      "launchctl bootout gui/501/sh.hitmeup.hmud",
      `launchctl bootstrap gui/501 ${plist()}`,
    ]);
  });

  test("a bootout failure other than not-loaded stops install", async () => {
    const { ctx, calls } = fake("darwin", { bootout: { code: 5, stderr: "Input/output error" } });
    await expect(install(job(), ctx)).rejects.toThrow(/bootout.*Input\/output error/);
    expect(calls).toEqual(["launchctl bootout gui/501/sh.hitmeup.hmud"]);
  });

  test("a failed uninstall keeps the job file (macOS bootout, Linux disable)", async () => {
    await install(job(), fake("darwin").ctx);
    const mac = fake("darwin", { bootout: { code: 5, stderr: "busy" } });
    await expect(uninstall(job(), mac.ctx)).rejects.toThrow(/bootout/);
    expect(existsSync(plist())).toBe(true);
    await install(job(), fake("linux", { "is-active": { code: 3 } }).ctx);
    const lin = fake("linux", { disable: { code: 1, stderr: "denied" } });
    await expect(uninstall(job(), lin.ctx)).rejects.toThrow(/disable.*denied/);
    expect(existsSync(unit())).toBe(true);
  });

  test("status fails when systemctl show or launchctl print errors out", async () => {
    await install(job(), fake("linux", { "is-active": { code: 3 } }).ctx);
    await expect(
      status(job(), fake("linux", { show: { code: 1, stderr: "bus down" } }).ctx),
    ).rejects.toThrow(/systemctl show.*bus down/);
    await install(job(), fake("darwin").ctx);
    await expect(
      status(job(), fake("darwin", { print: { code: 1, stderr: "boom" } }).ctx),
    ).rejects.toThrow(/launchctl print.*boom/);
  });

  test("a failed bootstrap is an error", async () => {
    const { ctx } = fake("darwin", { bootstrap: { code: 5, stderr: "Input/output error" } });
    await expect(install(job(), ctx)).rejects.toThrow(/bootstrap.*Input\/output error/);
  });

  // launchd still holds a job for a moment after its bootout returns: a start
  // in that time fails with error 5 and would leave the service stopped.
  test("macOS: a start refused just after the stop of a running job is tried again", async () => {
    const busy = { code: 5, stderr: "Bootstrap failed: 5: Input/output error" };
    const { ctx, calls, pauses } = fake("darwin", { bootstrap: [busy, busy, { code: 0 }] });
    await install(job(), ctx);
    const start = `launchctl bootstrap gui/501 ${plist()}`;
    expect(calls).toEqual(["launchctl bootout gui/501/sh.hitmeup.hmud", start, start, start]);
    expect(pauses).toEqual([250, 250]);
  });

  test("macOS: the tries end after the job's stop time; nothing stopped, or another error, is not tried again", async () => {
    const busy = { code: 5, stderr: "Bootstrap failed: 5: Input/output error" };
    // A job that never lets go: 35 s of tries, then the error.
    const stuck = fake("darwin", { bootstrap: busy });
    await expect(install(job(), stuck.ctx)).rejects.toThrow(/bootstrap.*exit 5/);
    expect(stuck.pauses.reduce((a, b) => a + b, 0)).toBe(35_000);
    // Nothing was loaded: error 5 is about the job itself.
    const first = fake("darwin", { bootout: { code: 3, stderr: "not loaded" }, bootstrap: busy });
    await expect(install(job(), first.ctx)).rejects.toThrow(/bootstrap.*exit 5/);
    expect([first.calls.length, first.pauses]).toEqual([2, []]);
    // Another error after a stop.
    const other = fake("darwin", { bootstrap: { code: 1, stderr: "denied" } });
    await expect(install(job(), other.ctx)).rejects.toThrow(/bootstrap.*denied/);
    expect([other.calls.length, other.pauses]).toEqual([2, []]);
  });
});

describe("uninstall", () => {
  test("macOS: bootout then delete", async () => {
    await install(job(), fake("darwin").ctx);
    const { ctx, calls } = fake("darwin");
    await uninstall(job(), ctx);
    expect(calls).toEqual(["launchctl bootout gui/501/sh.hitmeup.hmud"]);
    expect(existsSync(plist())).toBe(false);
  });

  test("Linux: disable, delete, reload", async () => {
    await install(job(), fake("linux").ctx);
    const { ctx, calls } = fake("linux");
    await uninstall(job(), ctx);
    expect(calls).toEqual([
      "systemctl --user disable --now hmud.service",
      "systemctl --user daemon-reload",
    ]);
    expect(existsSync(unit())).toBe(false);
  });

  for (const platform of ["darwin", "linux"]) {
    test(`${platform}: nothing installed says so and succeeds`, async () => {
      const { ctx, calls, lines } = fake(platform);
      await uninstall(job(), ctx);
      expect(calls).toEqual([]);
      expect(lines.join("\n")).toContain("not installed");
    });
  }
});

describe("status", () => {
  test("not installed", async () => {
    const { ctx, lines } = fake("darwin");
    const st = await status(job(), ctx);
    expect(st.installed).toBe(false);
    expect(lines.join("\n")).toContain("not installed");
  });

  test("macOS running shows pid and log", async () => {
    await install(job(), fake("darwin").ctx);
    const { ctx, lines } = fake("darwin", {
      "launchctl print": {
        stdout: "{\n\tstate = running\n\tpid = 4242\n\tlast exit code = (never exited)\n}",
      },
    });
    const st = await status(job(), ctx);
    expect(st).toMatchObject({ installed: true, running: true, pid: 4242 });
    expect(lines.join("\n")).toContain("pid 4242");
    expect(lines.join("\n")).toContain(job().spec.logPath);
  });

  test("macOS crashed shows the non-zero exit code", async () => {
    await install(job(), fake("darwin").ctx);
    const { ctx, lines } = fake("darwin", {
      "launchctl print": { stdout: "{\n\tstate = spawn scheduled\n\tlast exit code = 78\n}" },
    });
    const st = await status(job(), ctx);
    expect(st).toMatchObject({ running: false, lastExitCode: 78 });
    expect(lines.join("\n")).toContain("last exit code: 78");
    expect(lines.join("\n")).toContain(job().spec.logPath);
  });

  test("Linux running and crashed", async () => {
    await install(job(), fake("linux").ctx);
    const run = fake("linux", {
      show: { stdout: "ActiveState=active\nMainPID=99\nExecMainStatus=0\n" },
    });
    expect(await status(job(), run.ctx)).toMatchObject({ running: true, pid: 99 });
    const bad = fake("linux", {
      show: { stdout: "ActiveState=activating\nMainPID=0\nExecMainStatus=1\n" },
    });
    const st = await status(job(), bad.ctx);
    expect(st).toMatchObject({ running: false, lastExitCode: 1 });
    expect(bad.lines.join("\n")).toContain(job().spec.logPath);
  });
});

describe("unsupported platform", () => {
  for (const [name, run] of [
    ["install", install],
    ["uninstall", uninstall],
    ["status", status],
  ] as const) {
    test(name, async () => {
      const { ctx, calls } = fake("win32");
      const err = await run(job(), ctx).catch((e: unknown) => e);
      expect(err).toMatchObject({ message: "not supported on this platform", exitCode: 1 });
      expect(calls).toEqual([]);
    });
  }
});
