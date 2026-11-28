/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The body of `POST /v1/projects/{p}/messages` (hitmeup-server
// routes/messages.rs SendReq) and its checks before anything is looked up.

import { ApiError, canonicalJson, checkBody, type Limits, parseLifetime } from "@hitmeup/proto";
import { z } from "zod";
import { invalid } from "../errors.ts";
import { AttachReq } from "../messaging/attach.ts";

const opt = <T extends z.ZodType>(t: T) => t.nullish().transform((v) => v ?? null);

/** `request` of a send: the A2A request it answers (a2a/answer.rs). */
export const TaskAnswer = z.object({
  /** The request message answered. */
  id: z.string(),
  /** The last answer: the task finishes. */
  final: z.boolean().default(false),
  /** With `final`: `completed` (the default) or `failed`. */
  state: opt(z.string()),
});
export type TaskAnswer = z.infer<typeof TaskAnswer>;

export const SendReq = z.object({
  /** `#group`, `#*` or `dm:@a,@b`. */
  chat: z.string(),
  /** Selector inside the chat whose members are woken. */
  notify: opt(z.string()),
  /** Body (at most `Limits.bodyChars` characters). */
  body: z.string(),
  /** `text` (default) or `event`. */
  kind: opt(z.string()),
  /** `"all"`: wake every recipient (owners and admins). */
  wake: opt(z.string()),
  /** Message id in the same chat. */
  reply_to: opt(z.string()),
  /** References (a list). */
  refs: z.unknown().transform((v) => v ?? null),
  /** `urgent`, `normal` (default) or `low`. */
  priority: opt(z.string()),
  /** Not supported yet: must be absent. */
  deliver_within: z.unknown().transform((v) => v ?? null),
  /** The message's lifetime (`30m`, `12h`, `90d`). */
  ttl: z.unknown().transform((v) => v ?? null),
  /** Files whose content was uploaded first. */
  attachments: z.array(AttachReq).default(() => []),
  /** `ask --collect`: collect the woken recipients' replies for this long (at most a day). */
  collect: z.unknown().transform((v) => v ?? null),
  /** The language of `body` (a tag like `en`). */
  lang: opt(z.string()),
  /** The A2A request this answers. */
  request: opt(TaskAnswer),
});
export type SendReq = z.infer<typeof SendReq>;

/** The longest `collect` window. */
export const COLLECT_MAX_MS = 86_400_000;

const unavailable = (what: string) =>
  new ApiError("feature.unavailable", `\`${what}\` arrives in a later version.`).withHint(
    `Send without \`${what}\`.`,
  );

/** The field checks of a send; the stored `refs` (canonical JSON) when given. */
export function validate(req: SendReq, limits: Limits): string | null {
  if (req.deliver_within !== null) throw unavailable("deliver_within");
  checkBody(req.body, limits);
  if (req.body.trim() === "") throw invalid("`body` is empty.");
  const kindOk = req.kind === null || req.kind === "text" || req.kind === "event";
  const prioOk = req.priority === null || ["urgent", "normal", "low"].includes(req.priority);
  if (!kindOk || !prioOk) throw invalid("`kind` is text|event; `priority` is urgent|normal|low.");
  if (req.wake !== null && req.wake !== "all") throw invalid('`wake` is "all" or absent.');
  if (req.refs === null) return null;
  if (!Array.isArray(req.refs)) throw invalid("`refs` is a list.");
  return canonicalJson(req.refs);
}

/** A lifetime field (`30m`, `12h`, `90d`), null for none; `forever` is not one here. */
export function lifetime(v: unknown, field: string): number | null {
  if (v === null) return null;
  const ms = typeof v === "string" ? parseLifetime(v) : undefined;
  if (ms === undefined || ms === null)
    throw invalid(`\`${field}\` is a lifetime like 30m, 12h or 90d.`);
  return ms;
}
