/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
const b64u = {
  toBuf(s) {
    const pad = "=".repeat((4 - (s.length % 4)) % 4);
    const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer;
  },
  fromBuf(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
};

export async function createPasskey(options, signal) {
  const pk = options.publicKey;
  pk.challenge = b64u.toBuf(pk.challenge);
  pk.user.id = b64u.toBuf(pk.user.id);
  (pk.excludeCredentials || []).forEach((c) => (c.id = b64u.toBuf(c.id)));
  const cred = await navigator.credentials.create({ publicKey: pk, signal });
  return {
    id: cred.id,
    rawId: b64u.fromBuf(cred.rawId),
    type: cred.type,
    extensions: cred.getClientExtensionResults(),
    response: {
      attestationObject: b64u.fromBuf(cred.response.attestationObject),
      clientDataJSON: b64u.fromBuf(cred.response.clientDataJSON),
      transports: cred.response.getTransports ? cred.response.getTransports() : [],
    },
  };
}

export async function getPasskey(options) {
  const pk = options.publicKey;
  pk.challenge = b64u.toBuf(pk.challenge);
  (pk.allowCredentials || []).forEach((c) => (c.id = b64u.toBuf(c.id)));
  const cred = await navigator.credentials.get({ publicKey: pk });
  const r = cred.response;
  return {
    id: cred.id,
    rawId: b64u.fromBuf(cred.rawId),
    type: cred.type,
    extensions: cred.getClientExtensionResults(),
    response: {
      authenticatorData: b64u.fromBuf(r.authenticatorData),
      clientDataJSON: b64u.fromBuf(r.clientDataJSON),
      signature: b64u.fromBuf(r.signature),
      userHandle: r.userHandle ? b64u.fromBuf(r.userHandle) : null,
    },
  };
}
