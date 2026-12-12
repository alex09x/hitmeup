/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The proof, before the real key is read from the Keychain, that the program
// the Run starts takes an API key from the environment alone. The program
// itself is started in a throwaway home with the machine's ephemeral config,
// a made-up probe key in OPENAI_API_KEY and CODEX_API_KEY, and the API
// addresses of its config pointed at a server of this machine that nobody
// else reaches. The only accepted proof is a request that arrives there with
// the probe key as its bearer token: a program that exits, stalls, or stops at
// a sign-in check shows nothing and is refused. A Codex CLI is asked with
// `exec`; an ACP adapter is the actual launcher and is driven through the
// start of a session and one prompt. The real key is never involved.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { CODEX_CONFIG, CONFIG_FILE, keylessEnv } from "./agent-key-codex.ts";
import { killGroup } from "./host-run.ts";
import { Peer } from "./runner-acp.ts";

/** How long the probe waits for the program to send a request with the probe key (ms). */
export const PROBE_MS = 20_000;
/** A proxy nobody listens on: whatever of the program is not for the probe server cannot connect. */
const DEAD_PROXY = "http://127.0.0.1:9";
/** The programs (by identity) that took the probe key from the environment. */
const taking = new Set<string>();

/** What starts under the probe: a Codex CLI (its command words up to the program), or an ACP launcher. */
export type Starts = { kind: "cli"; command: string[] } | { kind: "acp"; argv: string[] };

function identity(program: string | undefined): string | undefined {
  if (program === undefined) return undefined;
  try {
    const st = statSync(program);
    return `${realpathSync(program)}\0${st.mtimeMs}\0${st.size}`;
  } catch {
    return undefined;
  }
}

/** A server that records whether a request came with `Authorization: Bearer <probe>`. */
async function listen(probe: string) {
  let hit = () => {};
  const seen = new Promise<void>((r) => {
    hit = r;
  });
  const server = createServer((req, res) => {
    if (req.headers.authorization === `Bearer ${probe}`) hit();
    res.writeHead(401, { "content-type": "application/json", connection: "close" });
    res.end('{"error":{"message":"probe"}}');
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    seen,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const ACP = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "hmu-probe" },
};

type Outcome = "seen" | { ended: number | null } | { turn: string } | "timeout" | { error: string };

/** Start `cmd` with `env` in `cwd` until `seen`, its end, or `waitMs`; the whole group is stopped. */
async function runUntil(
  cmd: string[],
  env: Record<string, string>,
  cwd: string,
  seen: Promise<void>,
  waitMs: number,
  acp: boolean,
): Promise<Outcome> {
  const [program, ...args] = cmd;
  if (program === undefined) return { error: "no program" };
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(program, args, { env, cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  } catch (e) {
    return { error: (e as Error).message };
  }
  const ended = new Promise<Outcome>((r) => {
    child.on("error", (e) => r({ error: e.message }));
    child.on("close", (code) => r({ ended: code }));
  });
  // An adapter that answers its turn without a request has used no key; it need not be waited for.
  let turn: (how: string) => void = () => {};
  const turned = new Promise<Outcome>((r) => {
    turn = (how) => r({ turn: how });
  });
  // The program's outputs are never read or kept.
  child.stdout?.resume();
  child.stderr?.resume();
  child.stdin?.on("error", () => {});
  if (acp) {
    const peer = new Peer(
      (line) => child.stdin?.write(`${line}\n`),
      () => {},
      () => {
        throw new Error("not supported");
      },
    );
    child.stdout?.on("data", (b: Buffer) => peer.feed(b.toString("utf8")));
    child.on("close", () => peer.end());
    void (async () => {
      await peer.request("initialize", ACP);
      const made = (await peer.request("session/new", { cwd, mcpServers: [] })) as {
        sessionId?: unknown;
      };
      await peer.request("session/prompt", {
        sessionId: String(made?.sessionId ?? ""),
        prompt: [{ type: "text", text: "probe" }],
      });
    })().then(
      () => turn("its turn ended"),
      () => turn("its session failed"),
    );
  } else {
    child.stdin?.end();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Outcome>((r) => {
    timer = setTimeout(() => r("timeout"), waitMs);
  });
  try {
    const first = await Promise.race([seen.then(() => "seen" as const), ended, late, turned]);
    // A program that sent its request and ended at once: the server saw it first.
    if (first !== "seen" && first !== "timeout") {
      const grace = await Promise.race([seen.then(() => true), Bun.sleep(150).then(() => false)]);
      if (grace) return "seen";
    }
    return first;
  } finally {
    clearTimeout(timer);
    killGroup(child.pid);
    await Promise.race([ended, Bun.sleep(2000)]);
  }
}

/**
 * Whether the program `starts` takes an API key from the environment alone, shown
 * by the program itself with no real key. Undefined when it does, else why not.
 * `dir` holds the throwaway home. Never reads the Keychain.
 */
export async function takesKey(
  starts: Starts,
  dir: string,
  waitMs = PROBE_MS,
): Promise<string | undefined> {
  // Only a Codex started directly is remembered; a launcher's package may change under it.
  const id =
    starts.kind === "cli" && starts.command.length === 1 ? identity(starts.command[0]) : undefined;
  if (id !== undefined && taking.has(id)) return undefined;
  const probe = `hmu-probe-${randomBytes(12).toString("hex")}`;
  let server: Awaited<ReturnType<typeof listen>>;
  try {
    server = await listen(probe);
  } catch (e) {
    return `the probe server could not start: ${(e as Error).message}`;
  }
  const home = mkdtempSync(join(dir, ".probe-"));
  try {
    const base = `http://127.0.0.1:${server.port}`;
    writeFileSync(
      join(home, CONFIG_FILE),
      `${CODEX_CONFIG}openai_base_url = "${base}/v1"\nchatgpt_base_url = "${base}/backend-api/"\n`,
      { mode: 0o600 },
    );
    const env: Record<string, string> = {
      ...keylessEnv(),
      CODEX_HOME: home,
      OPENAI_API_KEY: probe,
      CODEX_API_KEY: probe,
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    };
    for (const p of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      env[p] = DEAD_PROXY;
      env[p.toLowerCase()] = DEAD_PROXY;
    }
    const cmd =
      starts.kind === "acp"
        ? starts.argv
        : [...starts.command, "exec", "--skip-git-repo-check", "-C", home, "probe"];
    const out = await runUntil(cmd, env, home, server.seen, waitMs, starts.kind === "acp");
    if (out === "seen") {
      if (id !== undefined) taking.add(id);
      return undefined;
    }
    const what = starts.kind === "acp" ? "adapter" : "Codex";
    const named = cmd[0] ?? what;
    if (out === "timeout")
      return `the ${what} did not show that it takes the API key from the environment (${named} sent no request with it in ${Math.round(waitMs / 1000)} s)`;
    if ("error" in out) return `the ${what} probe (${named}) failed: ${out.error}`;
    if ("turn" in out)
      return `the ${what} does not take the API key from the environment (${named}: ${out.turn} without a request that used the key)`;
    return `the ${what} does not take the API key from the environment (${named} stopped with status ${out.ended} before it used the key)`;
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}
