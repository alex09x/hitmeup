/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the sandboxed page may ask of the shell: a line to the network
// process and the lines from it, opening a page in the browser, copying text,
// and picking a file to attach. Nothing else of Electron or Node reaches it.

import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("hitmeup", {
  send: (line: string) => ipcRenderer.send("hitmeup:to-net", line),
  onLine: (f: (line: string) => void) => {
    ipcRenderer.on("hitmeup:from-net", (_e: unknown, line: string) => f(line));
    // Listening now: the shell gives the lines it held until this (src/shell/gate.ts).
    ipcRenderer.send("hitmeup:listening");
  },
  openUrl: (url: string) => ipcRenderer.invoke("hitmeup:open-url", url),
  openBoard: (url: string) => ipcRenderer.invoke("hitmeup:open-board", url),
  copy: (text: string) => ipcRenderer.invoke("hitmeup:copy", text),
  pickFile: () => ipcRenderer.invoke("hitmeup:pick-file"),
});
