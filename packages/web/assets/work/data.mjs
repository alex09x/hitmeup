/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {noteAnswer} from "./web-version.mjs";

const enc = encodeURIComponent;
export const apiUrl=path=>"/v1"+path;
export function route(path) {
  let parts;
  try {
    const segments = path.split("/").slice(2).filter(Boolean);
    parts = segments.slice(0,3).map(decodeURIComponent);
    if(parts[0]==="p"&&parts[1]&&parts[2]==="chats")return {view:"board",project:parts[1]};
    parts = parts.concat(segments.slice(3).map(decodeURIComponent));
  } catch {return {view:"missing"};}
  if (parts.length === 0) return {view:"home"};
  if(parts.length===2&&parts[0]==="projects"&&parts[1]==="new")return {view:"new-project"};
  if (parts.length === 1 && parts[0] === "waiting") return {view:"waiting"};
  if(parts.length===1&&parts[0]==="settings")return {view:"settings",tab:"defaults"};
  if(parts.length===2&&parts[0]==="account"&&["appearance","security","machines","agents","defaults"].includes(parts[1]))
    return {view:"settings",tab:parts[1]};
  if (parts[0] === "p" && parts[1]) {
    const project = parts[1];
    if (parts.length === 2) return {view:"board",project};
    if(parts.length===3&&parts[2]==="settings")return {view:"settings",project,tab:"team"};
    if(parts.length===4&&parts[2]==="settings"&&["team","work","rules","chain","people"].includes(parts[3]))
      return {view:"settings",project,tab:parts[3]};
    if(parts.length===4&&parts[2]==="agent")return {view:"agent",project,agent:parts[3]};
    if (parts[2] === "r" && parts[3]) {
      const request = parts[3];
      if (parts.length === 4) return {view:"request",project,request};
      if (parts.length === 6 && parts[4] === "t" && /^[1-9]\d*$/.test(parts[5]))
        return {view:"ticket",project,request,ticket:parts[5]};
    }
  }
  return {view:"missing"};
}

export function link({view,project,request,ticket,tab,agent}) {
  if (view === "waiting") return "/app/waiting";
  if(view==="new-project")return "/app/projects/new";
  if(view==="settings"&&!project&&tab==="defaults")return "/app/settings";
  if(view==="settings"&&!project)return "/app/account/"+(["security","machines","agents"].includes(tab)?tab:"appearance");
  if (!project) return "/app";
  let path = "/app/p/" + enc(project);
  if(view==="settings")return path+"/settings/"+(["people","rules","work","chain"].includes(tab)?tab:"team");
  if(view==="agent"&&agent)return path+"/agent/"+enc(agent);
  if (request) path += "/r/" + enc(request);
  if (request && ticket) path += "/t/" + enc(ticket);
  return path;
}

export function itemLocation(project, item) {
  if (item.kind === "request") return {project,request:item.name};
  const parts = /^(.*)#([1-9]\d*)$/.exec(item.name);
  return parts ? {project,request:parts[1],ticket:parts[2]} : {project};
}

export function headers() {
  const token = document.body.dataset.csrfCookie + "=";
  const csrf = document.cookie.split(";").map(x => x.trim()).find(x => x.startsWith(token));
  const result = {"Hmu-Version":"1"};
  if (csrf) result["Hmu-CSRF"] = csrf.slice(token.length);
  return result;
}

export async function api(path, opts = {}) {
  const h = headers();
  if (opts.body !== undefined) h["Content-Type"] = "application/json";
  if (opts.key) h["Idempotency-Key"] = opts.key;
  const res = await fetch(apiUrl(path), {
    method:opts.method || "GET", headers:h, credentials:"same-origin",
    cache:"no-store", redirect:"error", signal:opts.signal, body:JSON.stringify(opts.body),
  });
  // Every answer, also a refusal, may name newer web files.
  noteAnswer(res);
  opts.signal?.throwIfAborted();
  if (res.status === 204) return {};
  const data = await res.json().catch(() => null);
  opts.signal?.throwIfAborted();
  if (!res.ok) {
    const cause = data?.error ?? data;
    const err = new Error([cause?.message || "Request failed (" + res.status + ").",cause?.hint].filter(Boolean).join(" "));
    err.status = res.status;
    err.code = cause?.code;
    if (res.status === 401) location.replace("/login?next=" + enc(location.pathname));
    throw err;
  }
  if (data === null) throw new Error("The server returned an unreadable answer.");
  return data;
}
