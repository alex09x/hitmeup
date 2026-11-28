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
// window and opens the project's board. The window stays on that server: any
// other page opens in the browser. One board window; asked again, it goes to
// the new link.

import { BrowserWindow, shell } from "electron";
import { boardOrigin, onServer } from "./board-url.ts";

let board: BrowserWindow | undefined;

/** Open the board at one-time link `url` (nothing for anything else). */
export function openBoard(url: string): void {
  const origin = boardOrigin(url);
  if (origin === undefined) return;
  if (board === undefined || board.isDestroyed()) {
    const win = new BrowserWindow({
      width: 1360,
      height: 860,
      minWidth: 720,
      minHeight: 480,
      title: "hitmeup board",
      backgroundColor: "#0E1014",
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.webContents.on("will-navigate", (e, to) => {
      if (onServer(to, origin)) return;
      e.preventDefault();
      if (/^https?:\/\//.test(to)) void shell.openExternal(to);
    });
    win.webContents.setWindowOpenHandler(({ url: to }) => {
      if (/^https?:\/\//.test(to)) void shell.openExternal(to);
      return { action: "deny" };
    });
    win.on("closed", () => {
      board = undefined;
    });
    board = win;
  }
  // The header tells the server the link is opened by this app's board window, which signs in at
  // once; a link opened anywhere else asks first (server routes/web-link.ts).
  void board.loadURL(url, { extraHeaders: "hmu-board-link: 1\n" });
  board.show();
  board.focus();
}
