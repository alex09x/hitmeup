/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { files } from "@hitmeup/client";
import { forgetSecret, keychainOk, registerSecret } from "@hitmeup/proto";
import { switchOff } from "./agent-budget.ts";
import { type KeyAgent, scrubKey } from "./agent-key.ts";
import {
  clearKeyCleanup,
  hasKeyCleanups,
  identifyKey,
  type KeyCleanup,
  keyCleanupEntries,
  saveKeyCleanup,
} from "./agent-key-cleanup.ts";
import { lockAgentHome } from "./agent-key-fence.ts";
import { CleanupDir, checkCleanupDir, removeCleanupTree } from "./agent-key-path.ts";
import {
  type BeforeAgent,
  keyProcess,
  stopKeyGroup,
  waitForKeyGroup,
} from "./agent-key-process.ts";
import { launchKey } from "./agent-key-recovery-lookup.ts";
import { workerStateRoot } from "./agent-key-route.ts";
import { tryLock } from "./lock.ts";
import type { Done } from "./runner-exec.ts";

export const CHAT_CLEANUP_PENDING = "the chat agent's API key cleanup is pending";
const stateOf = (config: string) => join(workerStateRoot(config), "key-chat");
const workOf = (state: string, id: string) => join(state, "work", id);

async function finishChat(state: string, record: KeyCleanup) {
  await removeCleanupTree(record.folder);
  clearKeyCleanup(state, record.run);
}

export const hasChatCleanups = (config: string) => hasKeyCleanups(stateOf(config));

/** The same lock excludes both active keyed chats and recovery on this machine. */
export async function recoverChatKeys(config: string, security?: string): Promise<boolean> {
  const state = stateOf(config);
  checkCleanupDir(state);
  using held = tryLock(join(state, "lock"));
  if (held === undefined) return false;
  let clean = true;
  for (const entry of keyCleanupEntries(state)) {
    try {
      if ("damaged" in entry) throw new Error(CHAT_CLEANUP_PENDING);
      const { record } = entry;
      const folder = workOf(state, record.run);
      if (
        !keychainOk(record.service) ||
        record.agent === "." ||
        record.agent === ".." ||
        record.agent === "" ||
        basename(record.agent) !== record.agent ||
        record.folder !== folder ||
        record.home !== join(workerStateRoot(config), "agent-home", record.agent)
      )
        throw new Error(CHAT_CLEANUP_PENDING);
      using fence = lockAgentHome(workerStateRoot(config), record.agent);
      if (fence === undefined) throw new Error(CHAT_CLEANUP_PENDING);
      checkCleanupDir(folder);
      checkCleanupDir(record.home);
      if (record.process !== null) {
        if (!(await stopKeyGroup(record.process))) throw new Error(CHAT_CLEANUP_PENDING);
        record.process = null;
        saveKeyCleanup(state, record);
      }
      const key = record.discard ? null : await launchKey(config, record, security);
      if (key === undefined) throw new Error(CHAT_CLEANUP_PENDING);
      const off = (why: string) => switchOff(config, record.agent, why, Date.now());
      if (key === null) {
        fence.unchecked();
        off(
          "the chat agent's own folder could not be checked because the launch key is unavailable",
        );
        record.discard = true;
        saveKeyCleanup(state, record);
      } else {
        registerSecret(key);
        try {
          if (!(await scrubKey([], record.home, key, off))) throw new Error(CHAT_CLEANUP_PENDING);
        } finally {
          forgetSecret(key);
        }
      }
      await finishChat(state, record);
    } catch {
      clean = false;
    }
  }
  return clean;
}

type ChatDone = { done: Done; clean: boolean } | { refused: string };

export async function keyedChat(
  config: string,
  agent: KeyAgent,
  argv: string[],
  run: (cwd: string, set: [string, string][], gate: BeforeAgent) => Promise<Done>,
): Promise<ChatDone> {
  const state = stateOf(config);
  checkCleanupDir(state);
  files.createDir(state);
  using held = tryLock(join(state, "lock"));
  if (held === undefined || hasKeyCleanups(state)) return { refused: CHAT_CLEANUP_PENDING };
  using fence = lockAgentHome(agent.root, agent.agent);
  if (fence === undefined || fence.pending()) return { refused: CHAT_CLEANUP_PENDING };
  const id = randomUUID();
  const folder = workOf(state, id);
  const tmp = join(folder, "tmp");
  using pinned = CleanupDir.open(state);
  using work = pinned.childOrCreate("work");
  using workspace = work.childOrCreate(id);
  using temporary = workspace.childOrCreate("tmp");
  pinned.sync();
  work.sync();
  workspace.sync();
  const launch = await agent.launch(argv);
  if ("refused" in launch) {
    await removeCleanupTree(folder);
    return launch;
  }
  temporary.assertCurrent();
  workspace.assertCurrent();
  let note: KeyCleanup | undefined;
  const gate = (pid: number) => {
    const record: KeyCleanup = {
      run: id,
      agent: agent.agent,
      home: launch.home,
      folder,
      folders: [folder, tmp],
      service: agent.service,
      ...identifyKey(launch.credential),
      process: keyProcess(pid),
      discard: false,
    };
    fence.mark(state, id);
    saveKeyCleanup(state, record);
    note = record;
  };
  let clean = false;
  let done: Done;
  try {
    done = await run(folder, [["TMPDIR", tmp], ...launch.set], gate);
  } finally {
    // A cleanup error must never replace a failure from the adapter.
    try {
      const record = note;
      if (record === undefined) {
        await removeCleanupTree(folder);
        clean = !hasKeyCleanups(state);
      } else if (record.process !== null && (await waitForKeyGroup(record.process.pgid))) {
        record.process = null;
        saveKeyCleanup(state, record);
        if (await launch.after()) {
          await finishChat(state, record);
          clean = true;
        }
      }
    } catch {
      // A durable note already fences any invocation that started.
    }
  }
  return { done, clean };
}
