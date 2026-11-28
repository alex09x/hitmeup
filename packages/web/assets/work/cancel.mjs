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

export const CANCEL_WARNING="Будет отменён Request и все его Tickets. Запущенные Runs будут остановлены. Это нельзя отменить.";

// The body of the move to cancelled: the reason, when one was written, is the note.
export function cancelBody(reason){
  const note=String(reason||"").trim();
  return note?{to:"cancelled",note}:{to:"cancelled"};
}

// «Отменить» for the decision panel: a button that opens a confirmation in its
// place. Nothing is sent until the confirm button; «Назад» only closes it.
// `send(body)` is the page's own action helper, so busy, stale and error
// handling are the page's.
export function cancelControl(send){
  const box=el("div","stack");
  box.dataset.key="cancel";
  const closed=()=>box.replaceChildren(button("Отменить","btn btn--line",open));
  function open(){
    const reason=el("textarea","field");reason.rows=2;
    reason.setAttribute("aria-label","Причина отмены");
    const warning=el("p","bodytext",CANCEL_WARNING);
    warning.setAttribute("role","alert");
    box.replaceChildren(warning,el("label","stack","Причина (необязательно)",reason),
      el("div","row",
        button("Подтвердить отмену","btn btn--primary",()=>send(cancelBody(reason.value))),
        button("Назад","btn btn--line",closed)));
  }
  closed();
  return box;
}
