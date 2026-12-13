/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The text of a failed ACP session: what the peer rejected with, as the
// leading reason of the Run (the error first, the adapter's stderr after).

import { maskRegistered } from "@hitmeup/proto";
import { Done } from "./runner-exec.ts";
import { infrastructureReason } from "./runner-infrastructure.ts";

export const STREAMS_CLOSED = { code: -32000, message: "the agent closed its streams" };

/** Startup errors and an early stream close can be retried on another worker. */
export function acpEnd(
  error: unknown,
  stderr: string,
  secs: number,
  progress: { prompting: boolean; worked: boolean },
): Done {
  const lead = acpFailure(error);
  let startup: string | undefined;
  if (error === STREAMS_CLOSED && !progress.worked) startup = "The agent exited before work began.";
  else if (!progress.prompting) startup = `Agent startup failed: ${lead}`;
  return new Done(1, "", stderr, undefined, secs, lead, infrastructureReason(error) ?? startup);
}

/** The most characters of the JSON-RPC data kept in the text. */
const DATA_MAX = 1000;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** "the ACP session failed: <message>", with the code and the data when the peer sent them. */
export function acpFailure(e: unknown): string {
  const obj = isObject(e) ? e : undefined;
  let message: string;
  if (typeof obj?.message === "string") message = obj.message;
  else if (e instanceof Error) message = e.message;
  else message = String(e);
  let text = `the ACP session failed: ${message}`;
  if (obj === undefined) return text;
  if (obj.code !== undefined) text += ` (code ${String(obj.code)})`;
  if (obj.data !== undefined) {
    let data: string;
    try {
      data =
        JSON.stringify(obj.data, (_, v) => (typeof v === "string" ? maskRegistered(v) : v)) ??
        String(obj.data);
    } catch {
      data = String(obj.data);
    }
    data = maskRegistered(data);
    const chars = [...data];
    if (chars.length > DATA_MAX) data = `${chars.slice(0, DATA_MAX).join("")} [cut]`;
    text += ` data: ${data}`;
  }
  return text;
}
