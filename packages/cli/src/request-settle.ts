/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu request approve NAME` and `hmu request reject NAME`: a person who owns
// or administers the project settles a Request of an external author that
// waits. Same routes as the web UI; --if-rev is checked by the server like
// for other moves (`work.stale`), and a Request that is not waiting, or a
// member who may not, gets the server's own error.

import type { Command } from "commander";
import * as ops from "./board-ops.ts";
import type { Env } from "./env.ts";
import { printJson } from "./io.ts";
import { at, type Json, maybeStr, shown } from "./json.ts";
import { project, type Scope } from "./messages.ts";
import type { Scoped } from "./program-messages.ts";

export type Settle = "approve" | "reject";

const cap = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);

/** Approve or reject `code`, and print where it is now. */
export async function requestSettle(
  env: Env,
  s: Scope,
  how: Settle,
  code: string,
  note?: string,
  ifRev?: number,
) {
  const p = project(s, env);
  const move = how === "approve" ? ops.requestApprove : ops.requestReject;
  const v: Json = await move(s.client, p, code, ifRev, note);
  if (s.json) return printJson(env, v);
  const rev = at(v, "rev") === undefined ? "" : ` (rev ${shown(at(v, "rev"))})`;
  env.out(`${code} is in ${cap(maybeStr(v, "state") ?? "?")}${rev}\n`);
}

const WHAT: Record<Settle, string> = {
  approve: "approve a waiting Request of an external author: it becomes an ordinary one",
  reject: "reject a waiting Request of an external author: it is cancelled",
};

/** Add `approve` and `reject` to the `request` command. */
export function settleCommands(
  request: Command,
  env: Env,
  run: Scoped,
  int: (v: string) => number,
): void {
  for (const how of ["approve", "reject"] as const) {
    request
      .command(`${how} <code>`)
      .description(WHAT[how])
      .option("--note <note>", "a few words on why")
      .option("--if-rev <n>", "only if the Request is still at this revision", int)
      .action(
        run((s, code: string, o: { note?: string; ifRev?: number }) =>
          requestSettle(env, s, how, code, o.note, o.ifRev),
        ),
      );
  }
}
