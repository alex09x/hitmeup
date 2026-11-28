/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Bun runs all test files in one process, and the draft modules keep their
// state for the whole page. A test of what holds a reload starts from a page
// with no drafts left by another file: chat drafts, comment drafts, form
// drafts and unanswered sends are all cleared here.
import {mock} from "bun:test";
import {uploadFile, downloadFile, MAX_FILE_BYTES} from "../assets/work/chat-files.ts";
mock.module("../assets/work/chat-files.mjs", () => ({uploadFile, downloadFile, MAX_FILE_BYTES, MAX_FILES: 8}));
const {clearChatDrafts} = await import("../assets/work/chat-actions.ts");
const {clearCommentDrafts} = await import("../assets/work/comment-state.mjs");
const {resetDrafts} = await import("../assets/work/draft-store.ts");
const {resetForms} = await import("../assets/work/form-drafts.ts");
const {resetSends} = await import("../assets/work/pending-sends.ts");

/// Forget every draft and unanswered send another test file left behind.
export function cleanDrafts(): void {
  clearChatDrafts(); clearCommentDrafts(); resetDrafts(); resetForms(); resetSends();
}
