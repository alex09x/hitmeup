/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { keyAgentOf } from "../src/agent-key.ts";
import { cleanupJournalFiles } from "../src/agent-key-cleanup.ts";
import { CleanupDir } from "../src/agent-key-path.ts";
import { openAgentGate, waitForKeyGroup } from "../src/agent-key-process.ts";
import { workerStateRoot } from "../src/agent-key-route.ts";
import { local } from "../src/runner-exec.ts";
import { hasChatCleanups, keyedChat, recoverChatKeys } from "../src/worker-chat-key.ts";
import { handoffOf } from "./runner-end-kinds-support.ts";
import {
  cleanup,
  closeFixtures,
  crash,
  fixture,
  KEY,
  SETTING,
} from "./runner-key-cleanup-support.ts";
import { endsOf } from "./runner-plan-recover-support.ts";

afterEach(closeFixtures);

test("a chat failure keeps its original error and a durable cleanup obligation", async () => {
  const t = fixture();
  const config = t.m.configDir;
  const key = keyAgentOf("fake-keyed", SETTING, workerStateRoot(config), {
    programs: { security: t.security },
    switchOff: () => {},
  });
  cleanup.push(() => key.forget());
  const leak = join(t.home, "chat-leak");
  writeFileSync(
    t.program,
    '#!/bin/sh\nprintf "%s" "$ANTHROPIC_API_KEY" > "$CLAUDE_CONFIG_DIR/chat-leak"\n',
    { mode: 0o700 },
  );
  const remove = CleanupDir.prototype.remove;
  let blocked = true;
  const fail = spyOn(CleanupDir.prototype, "remove").mockImplementation(function (
    this: CleanupDir,
    name,
    directory,
  ) {
    if (blocked && name === "chat-leak") throw new Error("test unlink failure");
    remove.call(this, name, directory);
  });
  cleanup.push(() => fail.mockRestore());
  const argv = [t.program];
  const result = keyedChat(config, key, argv, async (cwd, set, beforeAgent) => {
    const done = await local(
      { argv, cwd, set, beforeAgent, timeoutMs: 5000, maxOutput: 1024 },
      new Promise(() => {}),
    );
    expect(done.ok()).toBe(true);
    throw new Error("original chat failure");
  });
  await expect(result).rejects.toThrow("original chat failure");
  expect(hasChatCleanups(config)).toBe(true);
  expect(existsSync(leak)).toBe(true);
  const w = t.runner();
  const lookups = readFileSync(t.lookups, "utf8");
  await w.as(() => w.r.take(t.handoff, performance.now(), () => {}));
  expect(readFileSync(t.lookups, "utf8")).toBe(lookups);
  expect(endsOf(t.m)[0]?.[1].failed).toContain("agent home is busy or needs cleanup");
  blocked = false;
  expect(await recoverChatKeys(config, t.security)).toBe(true);
  expect(existsSync(leak)).toBe(false);
  expect(hasChatCleanups(config)).toBe(false);
});

test("a symlinked chat work directory is refused before lookup", async () => {
  const t = fixture();
  const config = t.m.configDir;
  const root = workerStateRoot(config);
  const state = join(root, "key-chat");
  mkdirSync(state, { recursive: true });
  symlinkSync(t.m.dir, join(state, "work"));
  const key = keyAgentOf("fake-keyed", SETTING, root, {
    programs: { security: t.security },
    switchOff: () => {},
  });
  await expect(
    keyedChat(config, key, [t.program], async () => {
      throw new Error("adapter must not start");
    }),
  ).rejects.toThrow();
  expect(existsSync(t.lookups)).toBe(false);
});

test("replacing the journal directory cannot redirect the gate's write or release the agent", async () => {
  const t = fixture();
  t.script("touch '" + t.marker + "'");
  const original = cleanupJournalFiles.save;
  const displaced = join(t.m.state, "displaced");
  const save = spyOn(cleanupJournalFiles, "save").mockImplementation((dir, name, data) => {
    renameSync(dir.path, displaced);
    mkdirSync(dir.path);
    original(dir, name, data);
  });
  try {
    const w = t.runner();
    await w.as(() => w.r.take(t.handoff, performance.now(), () => {}));
    expect(existsSync(t.note)).toBe(false);
    expect(existsSync(join(displaced, t.note.slice(dirname(t.note).length + 1)))).toBe(true);
    expect(existsSync(t.marker)).toBe(false);
  } finally {
    save.mockRestore();
  }
});

for (const acp of [false, true]) {
  const path = acp ? "ACP" : "piped";
  test(`a keyed ${path} agent cannot start when its note cannot be saved`, async () => {
    const t = fixture();
    t.script(`touch '${t.marker}'`);
    const save = spyOn(cleanupJournalFiles, "save").mockImplementation(() => {
      throw new Error("test journal write failure");
    });
    cleanup.push(() => save.mockRestore());
    const w = t.runner(true, acp);
    await w.as(() => w.r.take(t.handoff, performance.now(), () => {}));
    expect(existsSync(t.marker)).toBe(false);
    expect(existsSync(t.observed)).toBe(false);
    expect(endsOf(t.m)[0]?.[1]).toHaveProperty("infrastructure");
  });

  test(`a keyed ${path} exec failure is an infrastructure interruption`, async () => {
    const t = fixture();
    // The executable exists, but its interpreter does not.
    writeFileSync(t.program, "#!/test/nonexistent-interpreter\n", { mode: 0o700 });
    const w = t.runner(true, acp);
    await w.as(() => w.r.take(t.handoff, performance.now(), () => {}));
    expect(endsOf(t.m)[0]?.[1]).toHaveProperty("infrastructure");
    expect(existsSync(t.note)).toBe(false);
  });
}

test("the keyed ACP adapter starts only after the durable note is visible", async () => {
  const t = fixture();
  const script = join(t.m.dir, "adapter.js");
  writeFileSync(
    script,
    `
  import { copyFileSync, writeFileSync } from "node:fs";
  import { createInterface } from "node:readline";
  copyFileSync(${JSON.stringify(t.note)}, ${JSON.stringify(t.observed)});
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    const result = {
      initialize: { protocolVersion: 1 },
      "session/new": { sessionId: "fake", configOptions: [] },
      "session/prompt": { stopReason: "end_turn" },
    }[method];
    if (method === "session/prompt") writeFileSync("../report.md", process.env.ANTHROPIC_API_KEY);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  }
  `,
  );
  writeFileSync(t.program, `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`, { mode: 0o700 });
  const w = t.runner(true, true);
  await w.as(() => w.r.take(t.handoff, performance.now(), () => {}));
  const note = readFileSync(t.observed, "utf8");
  expect(note).not.toContain(KEY);
  expect(JSON.parse(note)).toMatchObject({
    agent: "fake-keyed",
    process: { start: expect.any(String) },
  });
  expect(existsSync(t.note)).toBe(false);
  expect(endsOf(t.m)[0]?.[1].report).toBe("*".repeat(KEY.length));
});

test("a closed gate pipe reports a start failure through its write callback", async () => {
  const child = spawn("/bin/sh", ["-c", "exec 0<&-; exit 0"], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  child.stdin.on("error", () => {});
  await once(child, "exit");
  let wroteNote = false;
  expect(
    await openAgentGate(child, () => {
      wroteNote = true;
    }),
  ).toBe("the API key agent start gate could not be opened");
  expect(wroteNote).toBe(true);
});

test("a Runner stops the earlier keyed writer even when sign-in fails", async () => {
  const t = fixture();
  const { group } = await crash(t, "touch '" + t.marker + "'; sleep 60");
  const w = t.runner();
  const fresh = spyOn(w.r.own, "fresh").mockRejectedValue(new Error("test sign-in unavailable"));
  try {
    await expect(w.pass()).rejects.toThrow("test sign-in unavailable");
    expect(await waitForKeyGroup(group.pgid)).toBe(true);
    expect(JSON.parse(readFileSync(t.note, "utf8")).process).toBeNull();
    expect(readFileSync(t.lookups, "utf8").trim().split("\n")).toHaveLength(1);
    expect(endsOf(t.m)).toEqual([]);
  } finally {
    fresh.mockRestore();
  }
});

test("a keyed ACP review only caches a scrubbed verdict", async () => {
  const t = fixture();
  const script = join(t.m.dir, "review-adapter.js");
  writeFileSync(
    script,
    [
      'import { writeFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      "for await (const line of createInterface({ input: process.stdin })) {",
      "  const { id, method } = JSON.parse(line);",
      '  if (method === "session/prompt") {',
      "    const value = process.env.ANTHROPIC_API_KEY;",
      '    const escaped = value.replaceAll("s", "\\\\u0073");',
      '    writeFileSync("../verdict.json", \'{"criteria":[{"id":"c1","outcome":"met","reason":"checked"}],"landing_note":"\' + escaped + \'"}\');',
      "  }",
      '  const result = {initialize: {protocolVersion: 1}, "session/new": {sessionId: "fake", configOptions: []}, "session/prompt": {stopReason: "end_turn"}}[method];',
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");',
      "}",
    ].join("\n"),
  );
  writeFileSync(t.program, "#!/bin/sh\nexec '" + process.execPath + "' '" + script + "'\n", {
    mode: 0o700,
  });
  const h = handoffOf("RKEY", "review", []);
  const w = t.runner(true, true);
  expect(await w.as(() => w.r.take(h, performance.now(), () => {}))).toBe("ran");
  expect(endsOf(t.m)[0]?.[1]).toMatchObject({
    review: { verdict: { landing_note: "***", criteria: [{ id: "c1", outcome: "met" }] } },
  });
  expect(JSON.stringify(t.m.calls)).not.toContain(KEY);
  expect(existsSync(t.note)).toBe(false);
});
