/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A preview of the window without Electron or a server (test/preview,
// `bun test/preview/serve.ts`): the shell's preload played in the page, the
// network process played by a script that signs in at once and shows two
// projects, their chats, a loaded transcript and a thing for you. For looking
// at the window in a browser; not part of the app.

import { Live } from "@hitmeup/desktop-core/src/view.ts";
import type { FromHost, ToHost } from "../../src/host.ts";

const listeners: ((line: string) => void)[] = [];
const say = (m: FromHost) =>
  setTimeout(() => {
    for (const f of listeners) f(JSON.stringify(m));
  }, 10);

const live = new Live();
const ops: [string, string] = ["P", "group:G"];
const msg = (
  id: string,
  seq: number,
  from: [string, string],
  body: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  seq,
  project_id: "P",
  chat: { kind: "group", id: "G", name: "ops" },
  from: { name: from[0], kind: from[1] },
  body,
  deleted: null,
  pinned: false,
  created_at: `2026-11-28T09:${String(seq).padStart(2, "0")}:00Z`,
  attachments: [],
  ...extra,
});
const load = live.beginChat(ops);
live.finishChat(load, {
  items: [
    msg("m1", 1, ["bob", "human"], "Release **2.4** is cut. Who checks `arm64`?"),
    msg(
      "m2",
      2,
      ["builder", "agent"],
      "On it.\n\n```\ncargo test --release\n```\n- build: green\n- tests: 812 passed",
      { reply_to: "m1", session: "01J9ABCDEFQ4", hops: 1 },
    ),
    msg("m3", 3, ["reviewer", "agent"], "@alex please confirm the rollout", {
      attachments: [{ name: "plan.md", size: 2310 }],
    }),
  ],
});
live.apply({
  type: "notice",
  cursor: "c1",
  project_id: "P",
  data: {
    message_id: "m3",
    project_id: "P",
    chat: "ops",
    from_name: "reviewer",
    preview: "@alex please confirm the rollout",
    seq: 3,
    created_at: "2026-11-28T09:03:00Z",
  },
});

function handle(m: ToHost): void {
  if (m.k !== "desk_start" && m.k !== "desk") return;
  const desk = m.desk;
  const ev = (e: unknown) => say({ k: "desk", desk, ev: e } as FromHost);
  if (m.k === "desk_start") {
    ev({
      e: "projects",
      projects: [
        ["P", "shop"],
        ["Q", "lab"],
      ],
    });
    ev({
      e: "chats",
      project: "P",
      chats: {
        items: [
          {
            kind: "group",
            id: "G",
            name: "ops",
            ref: "#ops",
            for_you: 1,
            for_you_more: false,
            last: { preview: "@alex please confirm" },
          },
          { kind: "group", id: "A", name: "all", ref: "#all", for_you: 0 },
          {
            kind: "dm",
            id: "D1",
            ref: "D1",
            with: [{ id: "B", name: "builder", kind: "agent" }],
            peers: ["B"],
            for_you: 0,
          },
          {
            kind: "dm",
            id: "D2",
            ref: "D2",
            with: [{ id: "C", name: "carol", kind: "human" }],
            peers: ["C"],
            for_you: 0,
          },
        ],
      },
    });
    ev({
      e: "members",
      project: "P",
      members: {
        items: [
          { id: "B", name: "builder", kind: "agent", roles: ["developer"] },
          { id: "C", name: "carol", kind: "human", roles: [] },
        ],
      },
    });
    ev({ e: "status", line: "connected" });
    ev({ e: "outbox", result: { ok: true, value: [] } });
    ev({ e: "changed", live: live.snapshot() });
  } else if (m.cmd.c === "open") {
    ev({ e: "chat_loaded", key: m.cmd.row.key });
    ev({ e: "changed", live: live.snapshot() });
  } else if (m.cmd.c === "send") {
    ev({ e: "kept", submission: m.cmd.submission, result: { ok: true, value: m.cmd.submission } });
  }
}

(globalThis as unknown as { hitmeup: unknown }).hitmeup = {
  send: (line: string) => handle(JSON.parse(line) as ToHost),
  onLine: (f: (line: string) => void) => {
    listeners.push(f);
    say({
      k: "hello",
      who: { server: "https://hitmeup.example", username: "alex", device_id: "D" },
      appearance: new URLSearchParams(location.search).get("appearance") ?? "dark",
      favorites: [],
      offset_min: 0,
      platform: "darwin",
    });
  },
  openUrl: async () => {},
  copy: async () => {},
  pickFile: async () => undefined,
};
