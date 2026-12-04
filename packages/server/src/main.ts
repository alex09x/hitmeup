#!/usr/bin/env bun
/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The command line of `hmud` (hitmeup-server cli.rs): `init` prints the
// one-time setup link, `serve` runs the server until SIGINT or SIGTERM.

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { close } from "@hitmeup/store";
import { countAccounts } from "@hitmeup/store/src/server/accounts.ts";
import { openServer } from "@hitmeup/store/src/server/index.ts";
import { Command } from "commander";
import { router } from "./app.ts";
import { fileClock, systemClock } from "./clock.ts";
import { loadConfig, serverDbPath } from "./config.ts";
import { normalizeAll } from "./fed/alias.ts";
import { init } from "./init.ts";
import { splitListen } from "./listen.ts";
import { closeAll } from "./projects.ts";
import { reconcileMemberships } from "./routes/membership.ts";
import { registerService } from "./service-cmd.ts";
import { newState, TICK_MS } from "./state.ts";
import { websocket } from "./stream-socket.ts";
import { startTicks } from "./ticks.ts";

function runInit(config: string | undefined): void {
  const c = loadConfig(config ?? null);
  const out = init(c, Date.now());
  if (out.kind === "already_done") {
    console.log("Setup is already done: this server has an owner.");
    return;
  }
  console.log("Open this link within one hour to create the owner account:");
  console.log(out.link);
}

function runServe(config: string | undefined, webAssets: string | undefined): void {
  const c = loadConfig(config ?? null);
  if (webAssets !== undefined) c.web_assets = webAssets;
  if (c.web_assets !== null && !existsSync(join(c.web_assets, "index.html"))) {
    throw new Error(`No web shell in ${c.web_assets}. Run bun run build in the web package first.`);
  }
  mkdirSync(c.data_dir, { recursive: true });
  const db = openServer(serverDbPath(c));
  if (countAccounts(db) === 0) console.warn("no owner yet; run `hmud init` for the setup link");
  // Test mode only: a separate test process sets the time and the pace of the background work.
  const testClock = process.env.HMUD_TEST_CLOCK;
  const testMode = testClock !== undefined && testClock !== "";
  const clock = testMode ? fileClock(testClock) : systemClock;
  const ticks = Number(process.env.HMUD_TEST_TICKS ?? "");
  const state = newState(c, db, clock, Number.isInteger(ticks) && ticks > 0 ? ticks : TICK_MS);
  // A crash between a project's commit and the membership index write left
  // them apart: repaired before serving; a project that can't be is named.
  const repair = reconcileMemberships(db, state.projects, clock.nowMs());
  if (repair.changed > 0) console.warn(`membership index repaired: ${repair.changed}`);
  for (const [p, e] of repair.failed)
    console.error(`membership repair failed for project ${p}: ${e.message}`);
  // Links that can't be addressed get a free alias; a project that can't be repaired is quarantined.
  normalizeAll(state);
  const { hostname, port } = splitListen(c.listen);
  const app = router(state);
  const server = Bun.serve({ hostname, port, fetch: app.fetch, websocket, idleTimeout: 0 });
  // The first line a test process reads: where this server listens.
  console.log(`hmud ready ${server.hostname}:${server.port} public_url=${c.public_url}`);
  const stopTicks = startTicks(state);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    stopTicks();
    console.log("hmud shutting down");
    state.stopping = true;
    server.stop().then(() => {
      closeAll(state.projects);
      close(db);
      process.exit(0);
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // A test process holds our stdin: when it goes away (a test that failed or
  // ended without stopping us), so do we.
  if (testMode) {
    process.stdin.on("end", stop);
    process.stdin.on("close", stop);
    process.stdin.resume();
  }
}

const program = new Command("hmud").description("hitmeup server").version("0.1.0");
program
  .command("init")
  .description("Create the data directory and print the one-time setup link.")
  .option("--config <path>", "YAML config file (optional; HMUD_* env overrides it)")
  .action((o: { config?: string }) => runInit(o.config));
program
  .command("serve")
  .description("Run the server.")
  .option("--web-assets <DIR>", "Read web assets afresh from DIR for local development")
  .option("--config <path>", "YAML config file (optional; HMUD_* env overrides it)")
  .action((o: { config?: string; webAssets?: string }) => runServe(o.config, o.webAssets));
registerService(program);

try {
  program.parse();
} catch (e) {
  console.error(`hmud: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
