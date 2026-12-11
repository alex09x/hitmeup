/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el} from "./ui.mjs";

// The chain lines of a Request or group card: for each rule that fired, the
// project the request went to, where the answer stands, and the lines the
// server wrote (what was sent, the result, or why nothing was sent).

const STATES={sent:"sent, waiting for the answer",done:"done",stopped:"stopped at the limit",skipped:"skipped",
  cancelled:"cancelled",link_revoked:"link revoked",withdrawn:"withdrawn",answered:"answered"};

/// The head of one chain entry: «to beta · sent, waiting for the answer».
export const chainHead=c=>
  "to "+(c.project||"a project")+" · "+(STATES[c.state]||c.state)+(c.request?" · "+c.request:"");

/// The chain section of a card; null when the server returned no chain lines.
export function chainLines(chain){
  if(!Array.isArray(chain)||!chain.length)return null;
  const node=el("div","stack chain-lines");
  node.dataset.key="chain";
  for(const c of chain){
    const item=el("div","stack chain-line");
    item.dataset.rule=c.rule||"";item.dataset.state=c.state||"";
    item.append(el("p","bodytext chain-line__head",chainHead(c)));
    for(const l of c.lines||[]){
      const p=el("p","note work-text chain-line__text",String(l.text||"").replace(/\r\n?/g,"\n"));
      p.dataset.kind=l.kind||"";
      item.append(p);
    }
    node.append(item);
  }
  return node;
}
