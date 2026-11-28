/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,button} from "./ui.mjs";

export const CANCEL_WARNING="The Request and all its Tickets will be cancelled. Runs in progress will be stopped. This cannot be undone.";

// The body of the move to cancelled: the reason, when one was written, is the note.
export function cancelBody(reason){
  const note=String(reason||"").trim();
  return note?{to:"cancelled",note}:{to:"cancelled"};
}

// «Cancel» for the decision panel: a button that opens a confirmation in its
// place. Nothing is sent until the confirm button; «Back» only closes it.
// `send(body)` is the page's own action helper, so busy, stale and error
// handling are the page's.
export function cancelControl(send){
  const box=el("div","stack");
  box.dataset.key="cancel";
  const closed=()=>box.replaceChildren(button("Cancel","btn btn--line",open));
  function open(){
    const reason=el("textarea","field");reason.rows=2;
    reason.setAttribute("aria-label","Reason for cancelling");
    const warning=el("p","bodytext",CANCEL_WARNING);
    warning.setAttribute("role","alert");
    box.replaceChildren(warning,el("label","stack","Reason (optional)",reason),
      el("div","row",
        button("Confirm cancel","btn btn--primary",()=>send(cancelBody(reason.value))),
        button("Back","btn btn--line",closed)));
  }
  closed();
  return box;
}
