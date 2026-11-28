/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How Settings › Servers is drawn (crates/hitmeup-desktop src/
// servers_view.rs): the server, the CA file field, Use this CA file, and why
// a file was not used.

import type { Desk } from "./desk.ts";
import { useCa } from "./desk-servers.ts";
import { button, h } from "./dom.ts";

/** The Servers pane's body. */
export function serversView(d: Desk): HTMLElement[] {
  const doc = d.doc;
  const s = d.boards.servers;
  return [
    h(
      doc,
      "div",
      { class: "board", test: "servers" },
      h(doc, "div", { class: "bold" }, d.server),
      h(
        doc,
        "div",
        { class: "muted" },
        "Server CA file: only for a server whose certificate this computer does not trust. Ask its admin for the file.",
      ),
      s.input,
      s.using
        ? button(doc, "Using it…", true, undefined, "use-ca")
        : button(doc, "Use this CA file", true, () => useCa(d), "use-ca"),
      s.note === undefined ? null : h(doc, "div", { class: "pink", test: "servers-note" }, s.note),
    ),
  ];
}
