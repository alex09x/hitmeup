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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecResult, ServiceContext } from "@hitmeup/service";
import { Command } from "commander";
import {
  healthUrl,
  registerService,
  runService,
  type ServiceDeps,
  serverJob,
} from "../src/service-cmd.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmud-svc-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function fake(listen = "127.0.0.1:8443", replies: Record<string, Partial<ExecResult>> = {}) {
  const calls: string[] = [];
  const lines: string[] = [];
  const ctx: ServiceContext = {
    home: join(root, "home"),
    platform: "darwin",
    uid: 501,
    print: (l) => lines.push(l),
    exec: async (c, a) => {
      const line = [c, ...a].join(" ");
      calls.push(line);
      const key = Object.keys(replies).find((k) => line.includes(k));
      return { code: 0, stdout: "", stderr: "", ...(key ? replies[key] : {}) };
    },
  };
  const deps: ServiceDeps = {
    ctx,
    target: ["/opt/hmud/hmud"],
    env: { PATH: "/usr/bin", TOKEN: "secret" },
    cwd: root,
    fetch: (url, init) => fetch(url, init),
  };
  mkdirSync(join(root, "conf"), { recursive: true });
  writeFileSync(join(root, "conf", "hmud.yaml"), `listen: "${listen}"\ndata_dir: ./data\n`);
  return { deps, calls, lines };
}

const plist = () => join(root, "home/Library/LaunchAgents/sh.hitmeup.hmud.plist");

describe("hmud service install", () => {
  test("a relative config becomes an absolute argument", async () => {
    const { deps, calls } = fake();
    const job = serverJob("conf/hmud.yaml", deps);
    const abs = join(root, "conf", "hmud.yaml");
    expect(job.spec.programArguments).toEqual(["/opt/hmud/hmud", "serve", "--config", abs]);
    expect(job.spec.label).toBe("sh.hitmeup.hmud");
    expect(job.unitName).toBe("hmud.service");
    expect(job.spec.logPath).toBe(join(root, "data", "hmud.log"));
    expect(job.spec.environment).toEqual({ PATH: "/usr/bin" });

    await runService("install", "conf/hmud.yaml", deps);
    expect(readFileSync(plist(), "utf8")).toContain(`<string>${abs}</string>`);
    expect(calls.at(-1)).toBe(`launchctl bootstrap gui/501 ${plist()}`);
  });

  test("without a config the flag is left out", () => {
    const { deps } = fake();
    expect(serverJob(undefined, deps).spec.programArguments).toEqual(["/opt/hmud/hmud", "serve"]);
  });

  test("Linux uses hmud.service", async () => {
    const { deps, calls } = fake();
    deps.ctx.platform = "linux";
    await runService("install", "conf/hmud.yaml", deps);
    expect(existsSync(join(root, "home/.config/systemd/user/hmud.service"))).toBe(true);
    expect(calls).toContain("systemctl --user enable --now hmud.service");
  });
});

describe("registered commands", () => {
  async function parse(deps: ServiceDeps, ...argv: string[]) {
    const program = new Command("hmud").exitOverride();
    registerService(program, () => deps);
    await program.parseAsync(["service", ...argv], { from: "user" });
  }

  test("uninstall reaches the manager", async () => {
    const { deps, calls, lines } = fake();
    await parse(deps, "uninstall");
    expect(lines).toEqual(["sh.hitmeup.hmud is not installed"]);
    await parse(deps, "install", "--config", join(root, "conf", "hmud.yaml"));
    expect(existsSync(plist())).toBe(true);
    await parse(deps, "uninstall");
    expect(calls.at(-1)).toBe("launchctl bootout gui/501/sh.hitmeup.hmud");
    expect(existsSync(plist())).toBe(false);
  });

  test("status reaches the manager", async () => {
    const { deps, calls, lines } = fake("127.0.0.1:1", {
      "launchctl print": { stdout: "\tpid = 4242\n\tlast exit code = 0\n" },
    });
    await parse(deps, "install", "--config", join(root, "conf", "hmud.yaml"));
    await parse(deps, "status", "--config", join(root, "conf", "hmud.yaml"));
    expect(calls.at(-1)).toBe("launchctl print gui/501/sh.hitmeup.hmud");
    expect(lines).toContain("running: yes (pid 4242)");
  });
});

describe("hmud service status /healthz", () => {
  test("a server that answers ok is responding", async () => {
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (r) =>
        new URL(r.url).pathname === "/healthz"
          ? new Response("ok")
          : new Response("", { status: 404 }),
    });
    try {
      const { deps, lines } = fake(`127.0.0.1:${srv.port}`);
      await runService("status", "conf/hmud.yaml", deps);
      expect(lines.at(-1)).toBe("healthz: responding");
    } finally {
      await srv.stop(true);
    }
  });

  test("a closed port is not responding and does not throw", async () => {
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    const port = srv.port;
    await srv.stop(true);
    const { deps, lines } = fake(`127.0.0.1:${port}`);
    await runService("status", "conf/hmud.yaml", deps);
    expect(lines.at(-1)).toBe("healthz: not responding");
  });

  test("status without --config probes the address of the installed config", async () => {
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    try {
      const { deps, lines } = fake(`127.0.0.1:${srv.port}`);
      await runService("install", "conf/hmud.yaml", deps);
      const plistText = readFileSync(plist(), "utf8");
      expect(plistText).toContain(`<key>WorkingDirectory</key>\n  <string>${root}</string>`);
      const elsewhere = mkdtempSync(join(tmpdir(), "hmud-else-"));
      try {
        await runService("status", undefined, { ...deps, cwd: elsewhere });
        expect(lines.at(-1)).toBe("healthz: responding");
        expect(lines).toContain(`log: ${join(root, "data", "hmud.log")}`);
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    } finally {
      await srv.stop(true);
    }
  });

  test("the same recovery works from a systemd unit", async () => {
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    try {
      const { deps, lines } = fake(`127.0.0.1:${srv.port}`);
      deps.ctx.platform = "linux";
      await runService("install", "conf/hmud.yaml", deps);
      const unit = readFileSync(join(root, "home/.config/systemd/user/hmud.service"), "utf8");
      expect(unit).toContain(`WorkingDirectory=${root}\n`);
      await runService("status", undefined, deps);
      expect(lines.at(-1)).toBe("healthz: responding");
    } finally {
      await srv.stop(true);
    }
  });

  test("invoking HMUD_* overrides do not reach the probe or the log path", async () => {
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    const prev = { l: process.env.HMUD_LISTEN, d: process.env.HMUD_DATA_DIR };
    try {
      const { deps, lines } = fake(`127.0.0.1:${srv.port}`);
      await runService("install", "conf/hmud.yaml", deps);
      process.env.HMUD_LISTEN = "127.0.0.1:1";
      process.env.HMUD_DATA_DIR = join(root, "elsewhere");
      await runService("status", "conf/hmud.yaml", deps);
      expect(lines.at(-1)).toBe("healthz: responding");
      expect(lines).toContain(`log: ${join(root, "data", "hmud.log")}`);
    } finally {
      for (const [k, v] of [
        ["HMUD_LISTEN", prev.l],
        ["HMUD_DATA_DIR", prev.d],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await srv.stop(true);
    }
  });

  test("a service installed without --config keeps its directory for the log path", async () => {
    const { deps, lines } = fake();
    await runService("install", undefined, deps);
    const elsewhere = mkdtempSync(join(tmpdir(), "hmud-else-"));
    try {
      await runService("status", undefined, { ...deps, cwd: elsewhere });
      expect(lines).toContain(`log: ${join(root, "data", "hmud.log")}`);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("uninstall works when the installed config is gone or invalid", async () => {
    const { deps, calls } = fake();
    await runService("install", "conf/hmud.yaml", deps);
    writeFileSync(join(root, "conf", "hmud.yaml"), "listen: [unterminated\n");
    await runService("uninstall", undefined, deps);
    expect(calls.at(-1)).toBe("launchctl bootout gui/501/sh.hitmeup.hmud");
    expect(existsSync(plist())).toBe(false);
  });

  test("wildcard hosts are probed on loopback", () => {
    expect(healthUrl("0.0.0.0:9000")).toBe("http://127.0.0.1:9000/healthz");
    expect(healthUrl("[::]:9000")).toBe("http://127.0.0.1:9000/healthz");
    expect(healthUrl("[::1]:9000")).toBe("http://[::1]:9000/healthz");
  });
});
