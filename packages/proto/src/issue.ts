/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Request that came from a GitHub issue: the optional fields its view
// carries, and the bodies of Approve and Reject. API v1 stays compatible:
// every addition is optional, so a payload without them still parses.

import { z } from "zod";

/**
 * Where a Request made from an issue stands: `none` needs no approval,
 * `pending` waits for a person (its text stays hidden from agents).
 */
export const ApprovalState = z.enum(["none", "pending", "approved", "rejected"], {
  error: "The approval state is none, pending, approved or rejected.",
});
export type ApprovalState = z.infer<typeof ApprovalState>;

/**
 * The mark of a Request that waits for approval. A person sees it next to
 * the Request; an agent sees it in place of the title, which stays withheld.
 */
export const PENDING_MARK = "external author, waits for approval";

/** The issue fields of a Request view; all optional, `null` when it has no issue. */
export const IssueViewFields = {
  issue_url: z.string().nullish(),
  issue_number: z.number().int().min(1).nullish(),
  issue_author: z.string().nullish(),
  approval: ApprovalState.nullish(),
  /** `PENDING_MARK` while the Request waits for approval, else `null`. */
  hold: z.string().nullish(),
};

/**
 * A Request as the API shows it. Every field of an older payload is still
 * there and still optional where it was; fields this schema does not name
 * (`may_post`, `may_cancel`, ...) pass through untouched.
 */
export const RequestView = z.looseObject({
  id: z.string(),
  code: z.string(),
  title: z.string(),
  text: z.string().optional(),
  spec: z.string().nullish(),
  spec_rev: z.number().int().optional(),
  accepted_spec_rev: z.number().int().nullish(),
  state: z.string(),
  cancel_pending: z.boolean().optional(),
  rev: z.number().int(),
  chat_id: z.string().optional(),
  thread_id: z.string().optional(),
  origin: z.string().nullish(),
  created_by: z.string().optional(),
  created_at: z.union([z.string(), z.number()]).optional(),
  updated_at: z.union([z.string(), z.number()]).optional(),
  ...IssueViewFields,
});
export type RequestView = z.infer<typeof RequestView>;

const REV_ERROR = "The revision is a whole number.";
const NOTE_ERROR = "The note is text.";

/** `POST .../approve` and `.../reject`: the revision check is optional, as in other moves. */
export const ApproveBody = z.strictObject({
  if_rev: z.number({ error: REV_ERROR }).int({ error: REV_ERROR }).nullish(),
  note: z.string({ error: NOTE_ERROR }).nullish(),
});
export type ApproveBody = z.infer<typeof ApproveBody>;

export const RejectBody = ApproveBody;
export type RejectBody = ApproveBody;
