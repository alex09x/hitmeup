/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The web board (Requests, Tickets, the Team) in a window of the app. The
// network process asks the server for a one-time link with the app's own
// sign-in (POST /v1/auth/web-link); the link starts a web session in this
// window and opens the project's board. The window stays on that server: a
// navigation or a main-frame redirect anywhere else opens in the browser (a
// frame's is only stopped). One board window, for one server; asked for
// another server's link, it is made anew. It closes with the app's main
// window; a link that does not load is said in it.

import { BrowserWindow, shell } from "electron";
import { boardOrigin, onServer } from "./board-url.ts";

/** Chromium's code for a load given up for another (a newer link, a redirect held back). */
const ERR_ABORTED = -3;

/** The board window, its server, its newest link's number, and whether a redirect of that load was held back. */
let board: { win: BrowserWindow; origin: string; load: number; held: boolean } | undefined;

/** A web page in the browser; a failure to start it is only noted (never the URL). */
function external(to: string): void {
  if (!/^https?:\/\//.test(to)) return;
  shell
    .openExternal(to)
    .catch(() => console.error("hitmeup board: the browser did not open a page"));
}

/** Off the board's server: not opened here; the main frame's page opens in the browser. */
function elsewhere(
  e: { preventDefault(): void },
  to: string,
  origin: string,
  mainFrame: boolean,
  redirect: boolean,
): void {
  if (onServer(to, origin)) return;
  e.preventDefault();
  // A frame's redirect (or one that does not say it is the main frame's) never opens a page by itself.
  if (!mainFrame) return;
  // A main-frame redirect held back aborts the link's own load on purpose: nothing to say for it.
  if (redirect && board !== undefined) board.held = true;
  external(to);
}

function makeWindow(origin: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    title: "hitmeup board",
    backgroundColor: "#0E1014",
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.on("will-navigate", (e, to) => elsewhere(e, to, origin, true, false));
  // A redirect (the link's own to the board, or any later one) is held to the same server too.
  win.webContents.on("will-redirect", (e, to, _inPlace, mainFrame) =>
    elsewhere(e, to, origin, mainFrame === true, true),
  );
  win.webContents.setWindowOpenHandler(({ url: to }) => {
    external(to);
    return { action: "deny" };
  });
  win.on("closed", () => {
    if (board?.win === win) board = undefined;
  });
  return win;
}

/** What the window says when the link does not load (no URL: it carries a sign-in). */
const failedPage = (why: string) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(
    `<!doctype html><title>hitmeup board</title><body style="font:14px system-ui;color:#E7E9EE;background:#0E1014;padding:32px"><h1>The board did not open</h1><p>${why.replace(/[&<>"']/g, "")}</p><p>Open it again from the app.</p>`,
  )}`;

/** Open the board at one-time link `url` (nothing for anything else). */
export function openBoard(url: string): void {
  const origin = boardOrigin(url);
  if (origin === undefined) return;
  // Another server: its own window, so the first one's rules never let the new one go astray.
  // destroy(), not close(): a page cannot keep it open.
  if (board !== undefined && (board.win.isDestroyed() || board.origin !== origin)) {
    if (!board.win.isDestroyed()) board.win.destroy();
    board = undefined;
  }
  if (board === undefined) board = { win: makeWindow(origin), origin, load: 0, held: false };
  const b = board;
  const win = b.win;
  b.load += 1;
  b.held = false;
  const mine = b.load;
  // The header tells the server the link is opened by this app's board window, which signs in at
  // once; a link opened anywhere else asks first (server routes/web-link.ts).
  win
    .loadURL(url, { extraHeaders: "hmu-board-link: 1\n" })
    .catch((e: { errno?: number; code?: string }) => {
      // A newer link took the window: whatever became of this one, nothing to say over it.
      if (win.isDestroyed() || b.load !== mine) return;
      // Its redirect held back on purpose: nothing to say. Any other abort (an empty answer,
      // say) is a failure like the rest.
      if (e.errno === ERR_ABORTED && b.held) return;
      win
        .loadURL(failedPage(`Could not reach the server (${e.code ?? "error"}).`))
        .catch(() => console.error("hitmeup board: the failure page did not open"));
    });
  win.show();
  win.focus();
}

/** The app's main window closed: the board goes with it (destroy(): a page cannot keep it open). */
export function closeBoard(): void {
  if (board !== undefined && !board.win.isDestroyed()) board.win.destroy();
  board = undefined;
}
