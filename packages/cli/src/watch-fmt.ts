/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lines `hmu watch` prints (crates/hmu/src/watch_fmt.rs). A wake notice
// is one pointer line with a complete command:
// `hmu <id> from @x in #ops "preview" -> hmu -p shop read <id>`.

import { at, type Json, maybeStr, str } from "./json.ts";
import { arg, chatName, type ProjectNames, line as safe } from "./msgfmt.ts";

const s = (v: Json, k: string) => safe(str(v, k), 80);

function notice(n: Json, names: ProjectNames): string {
  const id = str(n, "message_id");
  const c = s(n, "chat");
  const chat = c === "dm" ? "a DM" : `#${c}`;
  const pid = str(n, "project_id");
  return `hmu ${id} from @${s(n, "from_name")} in ${chat}  "${s(n, "preview")}"  -> hmu -p ${arg(names.get(pid) ?? pid)} read ${id}`;
}

/** One line for an event frame; undefined when there is nothing to show. */
export function watchLine(f: Json, names: ProjectNames): string | undefined {
  const d = at(f, "data");
  const id = (k: string) => str(d, k);
  switch (maybeStr(f, "type")) {
    case "notice":
      return notice(d, names);
    case "message.created": {
      const n = at(f, "notice");
      if (n !== null && typeof n === "object" && !Array.isArray(n)) return notice(n, names);
      return `${chatName(d)} ${id("id")} @${s(at(d, "from"), "name")}: ${safe(str(d, "body"), 200)}`;
    }
    case "message.edited":
      return `edited ${id("id")}: ${safe(str(d, "body"), 200)}`;
    case "message.deleted":
      return `deleted ${id("message_id")}`;
    case "message.pinned":
      return `${at(d, "pinned") === true ? "pinned" : "unpinned"} ${id("message_id")}`;
    case "delivery.updated":
      return `delivery ${id("message_id")} ${maybeStr(d, "state") ?? (maybeStr(d, "taken_by") === undefined ? "" : "taken")}`;
    default:
      return undefined;
  }
}
