/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hitmeup`, the desktop app's shell (crates/hitmeup-desktop src/main.rs):
// one 1280×800 window titled hitmeup, its page sandboxed with no Node in it,
// and the network process beside it. The shell only carries messages between
// the two (one JSON line each), opens checked links in the browser, copies
// text and lets the person pick a file to attach. The window closed, the
// network process ends with it.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { app, BrowserWindow, clipboard, dialog, type IpcMainEvent, ipcMain, shell } from "electron";
import type { BoardLink } from "../protocol.ts";
import { closeBoard, openBoard } from "./board.ts";
import { takeBoard } from "./board-url.ts";
import { DeskIds, isDeskStop } from "./desk-ids.ts";
import { LineGate } from "./gate.ts";

/**
 * The folder of the app's files (main.js, preload.js, index.html). Never __dirname: the bundler
 * writes the source folder of the machine that built it into the bundle in its place.
 */
const appDir = () => app.getAppPath();

/** The network process: `HITMEUP_NET` (a program, or a script run by Bun), else the one beside the app. */
function netCommand(): [string, string[]] {
  const given = process.env.HITMEUP_NET;
  if (given?.endsWith(".ts")) return [process.env.BUN ?? "bun", [given]];
  if (given) return [given, []];
  const exe = process.platform === "win32" ? "hitmeup-net.exe" : "hitmeup-net";
  // Beside the app's code (a build run as is), else in the packaged app's resources.
  const beside = join(appDir(), exe);
  return [existsSync(beside) ? beside : join(process.resourcesPath, exe), []];
}

/** What the network process's `line` says of stopping: its own why, a stop with none, or nothing. */
function stopOf(line: string): "why" | "none" | undefined {
  try {
    const m = JSON.parse(line) as { k?: unknown; why?: unknown };
    if (m.k !== "stopped") return undefined;
    return typeof m.why === "string" && m.why.trim() !== "" ? "why" : "none";
  } catch {
    return undefined;
  }
}

function startNet(win: BrowserWindow, gate: LineGate, desks: DeskIds): ChildProcess {
  const [program, args] = netCommand();
  const net = spawn(program, args, { stdio: ["pipe", "pipe", "inherit"] });
  let buf = "";
  // Said once: a process that did not start reports "error" and then "close", and one that stops
  // says why itself before it exits; the first why is the useful one.
  let said = false;
  // Once it stops (said, ended, exited), no desk's sign-in is behind a board: none opens, a late
  // answer still read from its output neither.
  let gone = false;
  const end = () => {
    gone = true;
    closeBoard();
  };
  const open = (link: BoardLink) => (gone ? "The network side stopped." : openBoard(link));
  net.stdout?.setEncoding("utf8");
  net.stdout?.on("data", (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim() === "" || win.isDestroyed()) continue;
      const stop = stopOf(line);
      // The network side stopping ends every desk's sign-in here: the board goes with them.
      if (stop !== undefined) end();
      // A stop without a why the page can show is not passed on: the stop on "close" says it.
      if (stop === "none") continue;
      if (stop === "why") {
        if (said) continue;
        said = true;
      }
      // An answer for a desk the page no longer runs goes nowhere.
      const page = desks.toPage(line);
      if (page === undefined) continue;
      // The board's link is opened here, from the network process's own answer; the page only
      // learns whether it opened.
      gate.line(takeBoard(page, open));
    }
  });
  // (One that fails before the page listens is held by the gate.)
  const stopped = (why: string) => {
    // Stopped, said or not: no desk's sign-in is behind the board any more.
    end();
    if (said) return;
    said = true;
    if (!win.isDestroyed()) gate.line(JSON.stringify({ k: "stopped", why }));
  };
  const life = net as unknown as { on(event: string, f: (x: unknown) => void): void };
  life.on("error", (e) => stopped(`The network side did not start: ${(e as Error).message}`));
  // Exited: the board goes at once (its "close" may wait on an output another process holds); the
  // page is told on "close", after its last output is read.
  life.on("exit", end);
  // Its input closed before it exits (EPIPE on a write): handled, never an unhandled error, and
  // kept as the why; the stop itself is said on "close", after its stdout is read to the end.
  let inputWhy: string | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  net.stdin?.on("error", (e: Error) => {
    if (inputWhy !== undefined) return;
    const why = `The network side stopped taking requests (${e.message}): restart the app.`;
    inputWhy = why;
    // It may not exit by itself: after a short while for its last output, the stop is said
    // anyway and it is ended, so nothing waits for an answer that cannot come.
    grace = setTimeout(() => {
      stopped(why);
      net.kill();
    }, NO_INPUT_GRACE_MS);
    grace.unref?.();
  });
  // "close", not "exit": its stdout is read to the end first, so a last answer (an
  // appearance kept) reaches the page before it is told nothing more will come.
  life.on("close", (code) => {
    // Closed by itself: nothing left to end.
    if (grace !== undefined) clearTimeout(grace);
    stopped(inputWhy ?? `The network side stopped (${String(code ?? "signal")}): restart the app.`);
  });
  return net;
}

/** How long a network process whose input broke may still write its last output before it is ended. */
const NO_INPUT_GRACE_MS = 2000;

/** Only web pages leave the app, in the browser; the page checked them already. */
const webPage = (url: string) => /^https?:\/\//.test(url);

function open(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    // Rail, sidebar, the agent panel and still room for the transcript (assets/boards.css).
    minWidth: 900,
    minHeight: 560,
    title: "hitmeup",
    backgroundColor: "#0E1014",
    webPreferences: {
      preload: join(appDir(), "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const gate = new LineGate((line) => {
    if (!win.isDestroyed()) win.webContents.send("hitmeup:from-net", line);
  });
  const desks = new DeskIds();
  const net = startNet(win, gate, desks);
  const toNet = (lines: string[]) => {
    for (const l of lines) {
      // A desk stops (signed out, signed in again, another CA file, the page reloaded): the board
      // its sign-in opened goes with it, signed in as it is.
      if (isDeskStop(l)) closeBoard();
      // Its input broken (or closed): nothing more is written to it.
      if (net.stdin?.writable === true) net.stdin.write(`${l}\n`);
    }
  };
  const fromPage = (e: IpcMainEvent, line: unknown) => {
    if (e.sender !== win.webContents || typeof line !== "string") return;
    // One line is one command, for the network process and for the shell's desk numbers alike.
    if (/[\r\n]/.test(line)) return;
    toNet(desks.toNet(line));
  };
  const listening = (e: IpcMainEvent) => {
    if (e.sender === win.webContents) gate.open();
  };
  // The page replaced (a reload in place: did-navigate is the main frame's only) or its renderer
  // gone: its desks stop, and nothing of them reaches the next page. Until then the outgoing
  // document is the page, and its desks are live.
  win.webContents.on("did-navigate", () => {
    toNet(desks.reset());
    // A reloaded page starts from the network process's first word, like the first one did.
    if (gate.close()) toNet([JSON.stringify({ k: "hello" })]);
  });
  win.webContents.on("render-process-gone", () => toNet(desks.reset()));
  ipcMain.on("hitmeup:to-net", fromPage);
  ipcMain.on("hitmeup:listening", listening);
  ipcMain.handle("hitmeup:open-url", (_e: unknown, url: unknown) => {
    if (typeof url === "string" && webPage(url)) void shell.openExternal(url);
  });
  ipcMain.handle("hitmeup:copy", (_e: unknown, text: unknown) => {
    if (typeof text === "string") clipboard.writeText(text);
  });
  ipcMain.handle("hitmeup:pick-file", async () => {
    const r = await dialog.showOpenDialog(win, { properties: ["openFile"] });
    const path = r.filePaths[0];
    if (r.canceled || path === undefined) return undefined;
    return { path, name: basename(path), size: statSync(path).size };
  });
  // Nothing navigates away from the app's own page, and no other window opens.
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.on("closed", () => {
    // The board needs the app's sign-in and network side: it goes with the main window, and no
    // answer still on its way opens it again (no desk runs any more).
    desks.reset();
    closeBoard();
    ipcMain.off("hitmeup:to-net", fromPage);
    ipcMain.off("hitmeup:listening", listening);
    for (const ch of ["hitmeup:open-url", "hitmeup:copy", "hitmeup:pick-file"])
      ipcMain.removeHandler(ch);
    net.stdin?.end();
  });
  void win.loadFile(join(appDir(), "index.html"));
}

void app.whenReady().then(open);
app.on("window-all-closed", () => app.quit());
