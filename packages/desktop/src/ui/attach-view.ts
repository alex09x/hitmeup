/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a draft's files and a request's results are drawn
// (crates/hitmeup-desktop src/attach_view.rs and results_view.rs, the
// Interactions board): one line per file (name, how far or why not, a bar
// while on its way, Cancel / Retry / ✕) and the rules under them; the Attach
// button beside Send; the results card (`RESULTS · "the question"`, the counts
// once closed, one line per respondent, the footer, the next page, ✕).

import { line, rules } from "@hitmeup/desktop-core/src/attach.ts";
import { DEFAULT_LIMITS } from "@hitmeup/proto";
import type { Desk } from "./desk.ts";
import { cancelFile, chooseFiles, files, retryFile } from "./desk-attach.ts";
import {
  closeResults,
  moreResults,
  resultsCard,
  resultsHeading,
  resultsView,
} from "./desk-results.ts";
import { composer } from "./desk-send.ts";
import { button, h } from "./dom.ts";

/** The Attach button (the system's file chooser). */
export function attachButton(d: Desk): HTMLButtonElement {
  return button(d.doc, "Attach", false, () => void chooseFiles(d), "attach");
}

/** The open chat's draft files, if any. */
export function filesView(d: Desk): HTMLElement | undefined {
  const list = files(d);
  if (list.length === 0) return undefined;
  const doc = d.doc;
  // Each action leaves typing in the composer.
  const then = (f: () => void) => () => {
    f();
    d.focusNext = composer(d)?.el;
  };
  const rows = list.map((f) => {
    const [says, part] = line(f);
    const st = f.state.kind;
    const bad = st === "refused" || st === "interrupted";
    const remove = button(
      doc,
      "✕",
      false,
      then(() => cancelFile(d, f.id)),
      `file-remove-${f.id}`,
    );
    let actions: HTMLElement[];
    if (st === "reading" || st === "sending")
      actions = [
        button(
          doc,
          "Cancel",
          false,
          then(() => cancelFile(d, f.id)),
          `file-cancel-${f.id}`,
        ),
      ];
    // An interrupted file: Retry, or ✕ to send the rest without it.
    else if (st === "interrupted")
      actions = [
        button(
          doc,
          "Retry",
          false,
          then(() => retryFile(d, f.id)),
          `file-retry-${f.id}`,
        ),
        remove,
      ];
    else actions = [remove];
    const bar =
      part === null
        ? null
        : h(
            doc,
            "div",
            { class: "bar" },
            h(doc, "div", { class: "fill", style: `width:${Math.round(part * 100)}%` }),
          );
    return h(
      doc,
      "div",
      { class: "file-line", test: `file-${f.id}` },
      h(doc, "span", { class: "name" }, f.name),
      h(doc, "span", { class: bad ? "small pink" : "small muted" }, says),
      bar,
      ...actions,
    );
  });
  return h(
    doc,
    "div",
    { class: "files", test: "files" },
    ...rows,
    h(doc, "div", { class: "small dim" }, rules(DEFAULT_LIMITS)),
  );
}

/** The results asked from a menu, for the open chat. */
export function resultsBox(d: Desk): HTMLElement | undefined {
  const v = resultsView(d);
  if (v === undefined) return undefined;
  const doc = d.doc;
  const card = resultsCard(d);
  let body: HTMLElement;
  if (card === undefined)
    body =
      v.unread === undefined
        ? h(doc, "div", { class: "small muted" }, "Reading…")
        : h(doc, "div", { class: "pink" }, v.unread);
  else {
    const more =
      card.next === undefined || card.next === null
        ? null
        : button(
            doc,
            v.pending ? "Reading…" : "Next page",
            false,
            () => moreResults(d),
            "results-more",
          );
    body = h(
      doc,
      "div",
      { class: "col" },
      card.summary === undefined || card.summary === null
        ? null
        : h(doc, "div", { class: "bold" }, card.summary),
      ...card.rows.map((r: string) => h(doc, "div", {}, r)),
      v.unread === undefined
        ? null
        : h(doc, "div", { class: "pink" }, `The next page did not come: ${v.unread}`),
      h(doc, "div", { class: "small muted" }, card.footer),
      more,
    );
  }
  const close = button(doc, "✕", false, () => closeResults(d), "results-close");
  return h(
    doc,
    "div",
    { class: "card", test: "msg-results" },
    h(
      doc,
      "div",
      { class: "row spread" },
      h(doc, "div", { class: "bold" }, `RESULTS · ${resultsHeading(d) ?? ""}`),
      close,
    ),
    body,
  );
}
