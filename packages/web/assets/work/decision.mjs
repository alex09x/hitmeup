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
import {seatReasonText} from "./owner-seat.mjs";
import {acceptControl} from "./landing.mjs";

const commitId=sha=>sha?String(sha).slice(0,12):"unknown";

const plural=(n,one)=>n+" "+one+(n===1?"":"s");

// What happened, in plain sentences, from the facts the Ticket view holds.
export function whatHappened(t,candidate){
  const out=[];
  if(t.queue_blocker)out.push(seatReasonText(t.queue_blocker));
  else if(t.state==="queue")out.push("The Queue could not land this Ticket: "+(t.queue_problem||"the remote refused it")+".");
  else if(t.state==="ready")out.push("Its Runs ended with no green result several times in a row.");
  else if(t.conflict_unchecked)out.push("The base branch moved on, so the agent merged it into the candidate and resolved a conflict itself. No one has checked that resolution.");
  else if(candidate)out.push("A builder produced the candidate "+commitId(candidate.head_sha)+".");
  if(t.failed_reviews>0)out.push("The reviewer failed to give a verdict "+plural(t.failed_reviews,"time")+".");
  if(t.max_fix_rounds&&t.fix_round>=t.max_fix_rounds)out.push("All "+t.max_fix_rounds+" fix rounds are used.");
  if(t.note)out.push(t.note);
  return out;
}

// What to check, from the candidate: the commit, its base, the checks, and
// for a conflict the note to read the diff against the base.
export function whatToCheck(t,candidate){
  const out=[];
  // The revision a decision is taken at, as the panel showed it before.
  if(t.rev!==undefined&&t.rev!==null)out.push("Ticket revision "+t.rev+".");
  if(candidate){
    out.push("Candidate "+commitId(candidate.head_sha)+" on base "+commitId(candidate.base_sha)+".");
    const checks=candidate.facts?.checks||[];
    out.push(checks.length?checks.filter(c=>!c.skipped&&c.exit===0).length+" of "+checks.length+" checks passed.":"No check results were reported.");
  }
  if(t.conflict_unchecked)out.push("Conflict note: read the changes of the result commit against its base: the Candidate panel gives the exact command (Changes). The resolution must keep what the base had in the conflicted files, except what this Ticket asks to change.");
  if(t.open_criteria?.length)out.push("Not met: "+t.open_criteria.map(c=>c.id+" ("+(c.reason||"no reason given")+")").join("; ")+".");
  return out;
}

// The Your decision panel: what happened, what to check, which button, and
// the buttons. Every state that waits for a person gets at least one.
// `more`: the repository binding of the Ticket (`link`) and the Ticket's path.
// With a GitHub link the accept control offers the landing modes.
export function decisionPanel(ctx,t,candidate,act,side,more={}){
  const a=t.actions||{};
  if(a.accept){
    const label=candidate?"Accept candidate":"Accept manual Ticket";
    if(more.link?.github&&more.path)act.box.append(acceptControl(label,more.link.landing,body=>act.send(more.path+"/move",body,"POST")));
    else act.add(label,"/move",{to:"accepted"});
  }
  if(a.return_local&&!t.comments_local)act.withNote("Return for a fix","/move",{to:"ready"});
  if(a.return_peer)act.withNote("Return to "+t.delegation.peer,"/delegations/return",{ticket:t.name},ctx.scope);
  if(a.resume)act.add("Resume at this revision","/move",{to:"ready"});
  if(a.to_review)act.add("Back to Review","/move",{to:"review"});
  if(a.resume_landing)act.add("Resume landing","/move",{to:"queue"});
  if(a.release)act.add("Move to Ready","/move",{to:"ready"});
  if(a.supersede)act.add("Supersede","/move",{to:"superseded"},"btn btn--line");
  if(a.cancel)act.add("Cancel","/move",{to:"cancelled"},"btn btn--line");
  if(a.review_keep_done)act.add("Keep Ticket Done","/review-keep-done",{});
  if(a.reset_review_rounds)act.add("Reset review rounds","/review-rounds/reset",{},"btn btn--line");
  if(ctx.comments?.controlsAvailable)act.box.append(ctx.comments.returnControls());
  if(!act.box.children.length)return;
  side.classList.add("panel--you");
  side.append(el("h2","h3","Your decision"));
  const part=(title,lines)=>{if(lines.length)side.append(el("h3","h3",title),...lines.map(x=>el("p","note decision-line",x)));};
  part("What happened",whatHappened(t,candidate));
  part("What to check",whatToCheck(t,candidate));
  part("Which button",t.next_step?[t.next_step]:[]);
  side.append(act.box,act.note);
}
