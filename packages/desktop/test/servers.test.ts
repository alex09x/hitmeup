/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Settings › Servers on the desk (the desk's part of crates/hitmeup-desktop
// tests/root_reauth.rs settings_servers_uses_a_ca_file_without_signing_in_
// again; the root's part is the root's tests): the server and the CA file
// trusted now are shown, Use this CA file asks the root with what was typed
// (empty: the system's only), and a file the root could not use is said.

import { expect, test } from "bun:test";
import { boardsRig } from "./boards-support.ts";

test("Servers shows the CA file, asks the root to use another, and says why not", () => {
  const [r] = boardsRig();
  const asked: (string | undefined)[] = [];
  r.desk.onUseCa = (path) => void asked.push(path);
  r.desk.setServer("https://hitmeup.local");
  r.desk.setCa("/etc/hmu/old-ca.pem");
  r.desk.boards.show("servers");
  expect(r.desk.pane).toEqual({ pane: "servers" });
  expect(r.find("servers")?.textContent).toContain("https://hitmeup.local");
  const field = r.find("ca-path") as HTMLInputElement;
  // The file trusted now is in the field.
  expect(field.value).toBe("/etc/hmu/old-ca.pem");
  field.value = "  /tmp/new-ca.pem ";
  // A redraw keeps what is typed: the same field.
  expect(r.find("ca-path")).toBe(field);
  expect(field.value).toBe("  /tmp/new-ca.pem ");
  r.click("use-ca");
  expect(asked).toEqual(["/tmp/new-ca.pem"]);
  // The root could not use it: said, until it is shown again.
  r.desk.caRefused("/tmp/new-ca.pem is not a CA file (bad PEM).");
  expect(r.find("servers-note")?.textContent).toBe(
    "Not used: /tmp/new-ca.pem is not a CA file (bad PEM).",
  );
  r.desk.boards.show("servers");
  expect(r.find("servers-note")).toBeNull();
  // An empty field: the system's roots only.
  (r.find("ca-path") as HTMLInputElement).value = " ";
  r.click("use-ca");
  expect(asked).toEqual(["/tmp/new-ca.pem", undefined]);
});
