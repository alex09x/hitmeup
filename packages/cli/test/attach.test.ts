/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu attach`: the Rust tests of attach.rs and attach_write.rs.

import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeDir, type Files, sh, Target, writeFiles } from "../src/attach.ts";

const jsonOf = (files: Files, p: string) => JSON.parse(files.find(([r]) => r === p)?.[1] as string);
const tmp = () => mkdtempSync(join(tmpdir(), "hmu-attach-"));

describe("attach layouts", () => {
  test("the Claude plugin runs hmu as the agent and quotes paths", () => {
    const files = new Target("/opt/my tools/hmu", "shop/builder").claude(3600);
    expect(
      jsonOf(files, ".claude-plugin/plugin.json").name.startsWith("hitmeup-shop-builder-"),
    ).toBe(true);
    expect(jsonOf(files, ".mcp.json").mcpServers.hitmeup.args).toEqual([
      "--as",
      "shop/builder",
      "mcp",
    ]);
    const hooks = jsonOf(files, "hooks/hooks.json");
    const stop = hooks.hooks.Stop[0].hooks[0];
    expect([stop.asyncRewake, stop.timeout]).toEqual([true, 3600]);
    expect(stop.command).toBe(
      "HMU_HARNESS_PID=$PPID '/opt/my tools/hmu' --as shop/builder hook wait --wait-s 3540",
    );
    expect(hooks.hooks.UserPromptSubmit[0].hooks[0].command).toBe(
      "HMU_HARNESS_PID=$PPID '/opt/my tools/hmu' --as shop/builder hook prompt",
    );
    expect(sh("it's")).toBe("'it'\\''s'");
  });

  test("a non-default config dir goes with every command", () => {
    const t = new Target("/bin/hmu", "shop/builder", "/tmp/my cfg");
    const files = t.claude(600);
    expect(jsonOf(files, "hooks/hooks.json").hooks.SessionStart[0].hooks[0].command).toBe(
      "HMU_HARNESS_PID=$PPID HMU_CONFIG_DIR='/tmp/my cfg' /bin/hmu --as shop/builder hook session-start",
    );
    expect(jsonOf(files, ".mcp.json").mcpServers.hitmeup.env.HMU_CONFIG_DIR).toBe("/tmp/my cfg");
    const codex = t.codex();
    const toml = codex.find(([r]) => r === ".codex/config.toml")?.[1] as string;
    expect(toml).toContain('command = "/bin/hmu"\nargs = ["--as", "shop/builder", "mcp"]\n');
    expect(toml).toContain('env = { HMU_CONFIG_DIR = "/tmp/my cfg" }');
    const hooks = jsonOf(codex, ".codex/hooks.json");
    expect(Array.isArray(hooks.hooks.UserPromptSubmit)).toBe(true);
    const stop = hooks.hooks.Stop[0].hooks[0];
    expect(stop.async).toBe(true);
    expect(stop.asyncRewake).toBeUndefined();
    expect(stop.command.endsWith("hook wait --deliver codex-queue --wait-s 3540")).toBe(true);
  });

  test("Gemini gets T1 on BeforeAgent with millisecond timeouts", () => {
    const s = jsonOf(new Target("/bin/hmu", "shop/builder").gemini(), ".gemini/settings.json");
    const h = s.hooks.BeforeAgent[0].hooks[0];
    expect(h.command).toBe("HMU_HARNESS_PID=$PPID /bin/hmu --as shop/builder hook prompt");
    expect(h.timeout).toBe(30_000);
    expect(Array.isArray(s.hooks.SessionStart) && s.hooks.UserPromptSubmit === undefined).toBe(
      true,
    );
    expect(s.mcpServers.hitmeup.args).toEqual(["--as", "shop/builder", "mcp"]);
  });

  test("identities that join alike get different plugins and dirs", () => {
    const t = (addr: string) => new Target("/bin/hmu", addr);
    for (const [x, y] of [
      ["a-b/c", "a/b-c"],
      ["shop/build_bot", "shop/build-bot"],
      ["a_b/worker", "a-b/worker"],
      ["shop/Bot", "shop/bot"],
    ] as const) {
      expect(t(x).pluginName()).not.toBe(t(y).pluginName());
    }
    const n = t("shop/build_bot").pluginName();
    expect(n.startsWith("hitmeup-shop-build-bot-") && /^[a-z0-9-]+$/.test(n)).toBe(true);
    expect(claudeDir("/cfg", "a-b", "c")).not.toBe(claudeDir("/cfg", "a", "b-c"));
  });
});

describe("attach writes", () => {
  const target = (addr: string) => new Target("/bin/hmu", addr);

  test("two attachers in one dir: one wins whole", async () => {
    const d = tmp();
    const [a, b] = [target("shop/builder").codex(), target("shop/tuner").codex()];
    const r = await Promise.allSettled([writeFiles(d, a, true), writeFiles(d, b, true)]);
    const ok = r.map((x) => x.status === "fulfilled");
    expect(ok[0] !== ok[1]).toBe(true);
    const winner = ok[0] ? "shop/builder" : "shop/tuner";
    for (const [rel] of a) expect(readFileSync(join(d, rel), "utf8")).toContain(winner);
  });

  test("a file that is there leaves nothing half written", async () => {
    const d = tmp();
    const files = target("shop/builder").codex();
    const second = files[1]?.[0] as string;
    mkdirSync(dirname(join(d, second)), { recursive: true });
    writeFileSync(join(d, second), "theirs");
    let code = "";
    try {
      await writeFiles(d, files, true);
    } catch (e) {
      code = (e as { errorCode: string }).errorCode;
    }
    expect(code).toBe("client.exists");
    expect(existsSync(join(d, files[0]?.[0] as string))).toBe(false);
    expect(readFileSync(join(d, second), "utf8")).toBe("theirs");
  });

  test("our own files are replaced whole and no planted symlink is followed", async () => {
    const d = tmp();
    const [a, b] = [target("shop/builder").claude(600), target("shop/tuner").claude(600)];
    await Promise.all(
      Array.from({ length: 4 }, () => [writeFiles(d, a, false), writeFiles(d, b, false)]).flat(),
    );
    const texts = a.map(([rel]) => readFileSync(join(d, rel), "utf8"));
    const builder = texts.filter((t) => t.includes("shop/builder")).length;
    const tuner = texts.filter((t) => t.includes("shop/tuner")).length;
    expect(builder === texts.length || tuner === texts.length).toBe(true);
    const victim = join(d, "victim.txt");
    writeFileSync(victim, "keep me");
    symlinkSync(victim, join(d, ".mcp.hmu-tmp"));
    await writeFiles(d, a, false);
    expect(readFileSync(victim, "utf8")).toBe("keep me");
  });
});
