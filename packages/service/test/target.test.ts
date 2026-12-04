/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DEFAULT_PATH, resolveRunTarget, serviceEnvironment } from "../src/index.ts";

describe("serviceEnvironment", () => {
  test("carries only PATH and HMU_CONFIG_DIR", () => {
    const env = serviceEnvironment(
      {
        PATH: "/usr/bin:/opt/bin",
        HMU_CONFIG_DIR: "/cfg/hmu",
        HOME: "/home/a",
        HMU_TOKEN: "secret",
        SSH_AUTH_SOCK: "/tmp/agent",
        XPC_SERVICE_NAME: "x",
      },
      "/work",
    );
    expect(env).toEqual({ PATH: "/usr/bin:/opt/bin", HMU_CONFIG_DIR: "/cfg/hmu" });
    expect(Object.keys(env)).toEqual(["PATH", "HMU_CONFIG_DIR"]);
  });

  test("without HMU_CONFIG_DIR only PATH is present, other variables stay out", () => {
    const env = serviceEnvironment({ PATH: "/bin", HMU_TOKEN: "secret", HOME: "/h" }, "/work");
    expect(env).toEqual({ PATH: "/bin" });
    expect("HMU_CONFIG_DIR" in env).toBe(false);
  });

  test("empty or missing PATH falls back to the default; a relative config dir is made absolute", () => {
    expect(serviceEnvironment({ PATH: "" }, "/work").PATH).toBe(DEFAULT_PATH);
    expect(serviceEnvironment({}, "/work")).toEqual({ PATH: DEFAULT_PATH });
    expect(
      serviceEnvironment({ PATH: "/bin", HMU_CONFIG_DIR: "cfg" }, "/work").HMU_CONFIG_DIR,
    ).toBe("/work/cfg");
    expect(serviceEnvironment({ PATH: "/bin", HMU_CONFIG_DIR: "" }, "/work")).toEqual({
      PATH: "/bin",
    });
  });

  test("the real process environment yields only the two keys", () => {
    const saved = { ...process.env };
    process.env.HMU_TOKEN = "s3cret";
    process.env.SSH_AUTH_SOCK = "/tmp/agent";
    process.env.HMU_CONFIG_DIR = "/cfg/hmu";
    try {
      const env = serviceEnvironment();
      expect(Object.keys(env).sort()).toEqual(["HMU_CONFIG_DIR", "PATH"]);
      expect(JSON.stringify(env)).not.toContain("s3cret");
    } finally {
      for (const k of ["HMU_TOKEN", "SSH_AUTH_SOCK", "HMU_CONFIG_DIR"]) {
        const v = saved[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("resolveRunTarget", () => {
  test("a compiled binary runs itself", () => {
    expect(
      resolveRunTarget({ execPath: "/opt/hmu/hmud", main: "/$bunfs/root/hmud", cwd: "/work" }),
    ).toEqual(["/opt/hmu/hmud"]);
  });

  test("a source run is bun plus the absolute main.ts", () => {
    const target = resolveRunTarget({
      execPath: "/Users/a/.bun/bin/bun",
      main: "packages/server/src/main.ts",
      cwd: "/repo",
    });
    expect(target).toEqual(["/Users/a/.bun/bin/bun", "/repo/packages/server/src/main.ts"]);
    expect(target.every((p) => isAbsolute(p))).toBe(true);
  });

  test("an absolute main.ts stays as it is, a relative exec path is made absolute", () => {
    expect(resolveRunTarget({ execPath: "bin/bun", main: "/r/main.ts", cwd: "/work" })).toEqual([
      "/work/bin/bun",
      "/r/main.ts",
    ]);
  });

  test("this process: every returned path is absolute", () => {
    expect(resolveRunTarget().every((p) => isAbsolute(p))).toBe(true);
  });

  // A package manager keeps the file in a folder of its version and links it
  // from a folder on PATH. The job names the link: it lasts through an upgrade.
  test("the executable is named as PATH names it when that leads to the same file", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "svc-target-")));
    try {
      const versioned = join(root, "Cellar/bun/1.4.5/bin");
      const bin = join(root, "bin");
      const other = join(root, "other");
      for (const d of [versioned, bin, other]) mkdirSync(d, { recursive: true });
      writeFileSync(join(versioned, "bun"), "#!/bin/sh\n");
      writeFileSync(join(other, "bun"), "#!/bin/sh\n# another program of the same name\n");
      symlinkSync(join(versioned, "bun"), join(bin, "bun"));
      const run = (path: string) =>
        resolveRunTarget({
          execPath: join(versioned, "bun"),
          main: "/r/main.ts",
          cwd: "/work",
          path,
        });
      // The link on PATH, not the file of version 1.4.5; a relative entry and a missing folder are passed over.
      expect(run(`rel:${join(root, "none")}:${other}:${bin}`)).toEqual([
        join(bin, "bun"),
        "/r/main.ts",
      ]);
      // The same name that is another file is not it; with no link on PATH the file itself stays.
      expect(run(other)).toEqual([join(versioned, "bun"), "/r/main.ts"]);
      expect(run("")).toEqual([join(versioned, "bun"), "/r/main.ts"]);
      // A compiled binary gets its lasting name too.
      expect(
        resolveRunTarget({
          execPath: join(versioned, "bun"),
          main: "/$bunfs/root/hmud",
          path: bin,
        }),
      ).toEqual([join(bin, "bun")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
