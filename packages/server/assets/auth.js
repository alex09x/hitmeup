/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Browser side of the passkey pages: setup, login, device approval, recovery.
"use strict";


function cookie(name) {
  const m = document.cookie.split("; ").find((c) => c.startsWith(name + "="));
  return m ? m.slice(name.length + 1) : "";
}

async function api(path, body) {
  const headers = { "Content-Type": "application/json", "Hmu-Version": "1" };
  const csrf = cookie(document.body.dataset.csrfCookie);
  if (csrf) headers["Hmu-CSRF"] = csrf;
  const r = await fetch(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body || {}),
    credentials: "same-origin",
  });
  if (r.status === 204) return {};
  const v = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = v.error || {};
    throw new Error((e.message || r.statusText) + (e.hint ? " " + e.hint : ""));
  }
  return v;
}

async function createPasskey(options) {
  return (await import("/assets/work/webauthn.mjs")).createPasskey(options);
}

async function getPasskey(options) {
  return (await import("/assets/work/webauthn.mjs")).getPasskey(options);
}

const $ = (id) => document.getElementById(id);

function show(msg, isError) {
  const el = $("msg");
  el.textContent = msg;
  el.className = isError ? "msg err" : "msg";
}

function guard(form, run) {
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      await run();
    } catch (e) {
      show(e.message || String(e), true);
    } finally {
      btn.disabled = false;
    }
  });
}

// The server already checked data-next; the origin check below is a second
// line of defence: only a path on this origin is followed.
function nextUrl() {
  try {
    const u = new URL(document.body.dataset.next || "/", location.origin);
    return u.origin === location.origin ? u.pathname + u.search + u.hash : "/";
  } catch (_) {
    return "/";
  }
}

const pages = {
  setup() {
    guard($("form"), async () => {
      const base = "/v1/setup/" + encodeURIComponent(document.body.dataset.token) + "/passkey";
      const begin = await api(base + "/begin", {
        username: $("username").value,
        display_name: $("display_name").value,
      });
      const credential = await createPasskey(begin.options);
      const done = await api(base + "/finish", {
        ceremony_id: begin.ceremony_id,
        credential,
      });
      $("form").hidden = true;
      $("codes").textContent = done.recovery_codes.join("\n");
      $("done").hidden = false;
      show("");
    });
  },
  invite() {
    const base = "/v1/invites/" + encodeURIComponent(document.body.dataset.token);
    guard($("form"), async () => {
      const begin = await api(base + "/passkey/begin", {
        username: $("username").value,
        display_name: $("display_name").value,
      });
      const credential = await createPasskey(begin.options);
      const done = await api(base + "/passkey/finish", {
        ceremony_id: begin.ceremony_id,
        credential,
      });
      $("form").hidden = true;
      for (const id of ["join", "signin"]) if ($(id)) $(id).hidden = true;
      const j = done.joined || {};
      $("joined").textContent = j.project
        ? "Your account is ready, and you joined " + j.project.name + "."
        : "Your account is ready, but joining failed: " + ((j.error && j.error.message) || "unknown error") + " Ask for a new invite.";
      $("codes").textContent = done.recovery_codes.join("\n");
      $("done").hidden = false;
      show("");
    });
    // Shown only to a signed-in person (the page names the account).
    if ($("join")) {
      guard($("join"), async () => {
        const j = await api(base + "/accept", {});
        $("form").hidden = true;
        $("join").hidden = true;
        show("You joined " + j.project.name + ".");
      });
    }
  },
  login() {
    guard($("form"), async () => {
      const begin = await api("/v1/auth/passkey/begin", { username: $("username").value });
      const credential = await getPasskey(begin.options);
      await api("/v1/auth/passkey/finish", { ceremony_id: begin.ceremony_id, credential });
      location.href = nextUrl();
    });
  },
  device() {
    const form = $("form");
    if (!form) return; // lookup or "unknown code" view: a plain GET form
    const user_code = document.body.dataset.code;
    const decide = (decision) => async () => {
      await api("/v1/auth/device/decision", { user_code, decision });
      form.hidden = true;
      show(decision === "approve" ? "Approved. Go back to your terminal." : "Denied.");
    };
    guard(form, decide("approve"));
    $("deny").addEventListener("click", () => decide("deny")().catch((e) => show(e.message, true)));
  },
  recover() {
    // Step 1 burns a code and opens a 15-minute recovery session. Step 2
    // registers a passkey and can be retried (also after a reload) without
    // a second code.
    const toRegister = () => {
      $("redeem").hidden = true;
      $("register").hidden = false;
    };
    if (document.body.dataset.step === "register") toRegister();
    else $("redeem").hidden = false;
    guard($("redeem"), async () => {
      await api("/v1/auth/recovery", { username: $("username").value, code: $("code").value });
      toRegister();
      show("");
    });
    guard($("register"), async () => {
      const begin = await api("/v1/me/passkeys/begin", {});
      const credential = await createPasskey(begin.options);
      await api("/v1/me/passkeys/finish", {
        ceremony_id: begin.ceremony_id,
        credential,
        name: "recovered passkey",
      });
      location.href = "/";
    });
  },
  home() {
    const out = $("logout");
    if (out)
      out.addEventListener("click", () =>
        api("/v1/auth/logout").then(() => (location.href = "/login"), (e) => show(e.message, true)),
      );
  },
};

const page = pages[document.body.dataset.page];
if (page) page();
