/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
export function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children.filter(value => value !== undefined && value !== null));
  return node;
}

export function field(label, value = "") {
  const input = el("input", "field");
  input.value = value; input.setAttribute("aria-label", label);
  return {input, node: el("label", "stack", label, input)};
}

export function button(text, cls, click) {
  const node = el("button", cls, text);
  node.type = "button";
  node.addEventListener("click", click);
  return node;
}

export function anchor(text, href, cls) {
  const node = el("a", cls, text);
  node.href = href;
  return node;
}

export function hue(text) {
  return "sp" + (1 + Array.from(text).reduce((n, c) => (31 * n + c.codePointAt(0)) >>> 0, 0) % 5);
}

export function commitId(sha) {
  if(!sha)return null;
  const full=String(sha);
  const code=el("code","mono",/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(full)?full.slice(0,7):full);
  code.title=full;code.setAttribute("aria-label",full);
  return code;
}

export function errorBox(error) {
  return el("p", "error", error?.message || "The page could not be read.");
}

export function pref(key, fallback) {
  try { return JSON.parse(localStorage.getItem("hmu.web." + key)) ?? fallback; }
  catch { return fallback; }
}

export function save(key, value) {
  try { localStorage.setItem("hmu.web." + key, JSON.stringify(value)); } catch { /* Private browsing. */ }
}

const localTime=new Intl.DateTimeFormat(undefined,{dateStyle:"medium",timeStyle:"short"});
const shortTime=new Intl.DateTimeFormat(undefined,{hour:"numeric",minute:"2-digit"});
export function conversationTime(at){
  const ms=typeof at==="number"?at:typeof at==="string"&&/^\d{11,16}$/.test(at)?Number(at):Date.parse(at);
  const date=new Date(ms);
  if(!Number.isFinite(date.getTime()))return null;
  const time=el("time","comment-time",shortTime.format(date));
  time.dateTime=date.toISOString();time.title=localTime.format(date);
  return time;
}
export function journalTime(at){
  const value=Date.parse(at);
  const time=el("time","mono note",Number.isFinite(value)?localTime.format(value):at);
  time.dateTime=at;time.title=at;
  return time;
}
