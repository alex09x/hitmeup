/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The window's page: it waits for the network process's first word (the
// saved sign-in, the appearance, the favorites), then shows the first run or
// the desk. Everything it asks goes through the shell's preload as one JSON
// line; nothing of Node or Electron is here.

import type { FromHost, ToHost } from "../host.ts";
import { setLight } from "../theme.ts";
import type { Shell } from "./dom.ts";
import { Root } from "./root.ts";
import { HostStarter } from "./starter.ts";

type Preload = {
  send: (line: string) => void;
  onLine: (f: (line: string) => void) => void;
  openUrl: (url: string) => Promise<void>;
  openBoard: (url: string) => Promise<void>;
  copy: (text: string) => Promise<void>;
  pickFile: () => Promise<{ path: string; name: string; size: number } | undefined>;
};

const bridge = (globalThis as unknown as { hitmeup: Preload }).hitmeup;
const listeners: ((m: FromHost) => void)[] = [];
let hello: ((m: FromHost & { k: "hello" }) => void) | undefined;

bridge.onLine((line) => {
  let m: FromHost;
  try {
    m = JSON.parse(line) as FromHost;
  } catch {
    return;
  }
  if (m.k === "hello") hello?.(m);
  else if (m.k === "stopped") {
    const bar =
      document.getElementById("stopped") ??
      document.body.appendChild(document.createElement("div"));
    bar.id = "stopped";
    bar.className = "stopped";
    bar.textContent = m.why;
  }
  for (const f of listeners) f(m);
});

const shell: Shell = {
  openUrl: (url) => void bridge.openUrl(url),
  openBoard: (url) => void bridge.openBoard(url),
  copy: (text) => void bridge.copy(text),
  now: () => Date.now(),
  pickFile: () => bridge.pickFile(),
};

hello = (m) => {
  hello = undefined;
  const light =
    m.appearance === "light" ||
    (m.appearance === "system" && matchMedia("(prefers-color-scheme: light)").matches);
  setLight(document, light, m.platform);
  const starter = new HostStarter({
    send: (msg: ToHost) => bridge.send(JSON.stringify(msg)),
    onMessage: (f) => listeners.push(f),
  });
  const root = new Root(document, starter, shell, m.who, {
    offsetMin: m.offset_min,
    favorites: m.favorites,
    appearance: m.appearance,
    platform: m.platform,
  });
  document.body.replaceChildren(root.el);
};
