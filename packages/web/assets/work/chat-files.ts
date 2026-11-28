/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {headers} from "./data.mjs";
import {noteAnswer} from "./web-version.mjs";

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_FILES = 10;
function session(res) {
  if(res.status===401){
    location.replace("/login?next="+encodeURIComponent(location.pathname));
    throw Object.assign(new Error("Your session expired. Sign in again."),{status:401});
  }
}
function boundary(ctx) {
  const scope = ctx.scope, user = ctx.user;
  return () => {
    ctx.signal.throwIfAborted();
    if (ctx.scope !== scope || ctx.user !== user) throw new Error("The account or chat access changed. Open the chat again.");
  };
}
export async function uploadFile(ctx, file) {
  const check = boundary(ctx); check();
  if (file.size > MAX_FILE_BYTES) throw new Error("Choose a file no larger than 50 MiB.");
  if (!file.name?.trim() || Array.from(file.name).length > 255 || /[\\/\p{Cc}\p{Cf}]/u.test(file.name)) throw new Error("Choose a plain file name.");
  const bytes = await file.arrayBuffer();
  check();
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
  check();
  const res = await fetch("/v1" + ctx.scope + "/blobs/" + sha256, {
    method: "PUT", headers: {...headers(), "Content-Type": file.type || "application/octet-stream"},
    credentials: "same-origin", redirect: "error", signal: ctx.signal, body: bytes,
  });
  // An upload answer, also a refusal, may name newer web files.
  noteAnswer(res);
  check();session(res);
  if (!res.ok) throw Object.assign(new Error("File upload failed (" + res.status + "). Files are kept for retry."),{status:res.status});
  check();
  return {name: file.name, sha256};
}

export async function downloadFile(ctx, file) {
  const check = boundary(ctx); check();
  if (file.expired) throw new Error("This attachment has expired.");
  if (!/^[a-f0-9]{64}$/i.test(file.sha256)) throw new Error("Invalid attachment identifier.");
  const res = await fetch("/v1" + ctx.scope + "/blobs/" + file.sha256, {
    headers: headers(), credentials: "same-origin", redirect: "error", cache: "no-store", signal: ctx.signal,
  });
  noteAnswer(res);
  check();session(res);
  if (!res.ok) throw Object.assign(new Error("File download failed (" + res.status + ")."),{status:res.status});
  const blob = await res.blob(); check();
  const url = URL.createObjectURL(blob), a = document.createElement("a");
  a.href = url; a.download = String(file.name || "attachment").replace(/[\\/\x00-\x1f]/g, "_");
  a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
