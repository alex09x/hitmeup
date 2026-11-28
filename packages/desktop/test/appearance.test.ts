/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Appearance without a display (crates/hitmeup-desktop tests/appearance.rs):
// dark at first; light chosen applies at once and is kept by the network
// process; the system's choice follows the window; a choice not kept is
// said, the choice still applies; the declared colours of the locked Send
// and of the tint read in Light.

import { expect, test } from "bun:test";
import type { FromHost, ToHost } from "../src/host.ts";
import { colour, type Role } from "../src/theme.ts";
import { AppearanceState, showAppearance } from "../src/ui/desk-appearance.ts";
import { HostStarter } from "../src/ui/starter.ts";
import { boardsRig } from "./boards-support.ts";
import { settle } from "./support.ts";

test("the host's appearance_kept answers each keep in the order asked", async () => {
  const sent: ToHost[] = [];
  let deliver: (m: FromHost) => void = () => {};
  const s = new HostStarter({
    send: (m) => void sent.push(m),
    onMessage: (f) => {
      deliver = f;
    },
  });
  const first = s.keepAppearance("light");
  const second = s.keepAppearance("dark");
  expect(sent).toEqual([
    { k: "appearance", value: "light" },
    { k: "appearance", value: "dark" },
  ]);
  deliver({ k: "appearance_kept", result: { ok: false, why: "read-only" } });
  deliver({ k: "appearance_kept", result: { ok: true, value: null } });
  expect(await first).toEqual({ ok: false, why: "read-only" });
  expect(await second).toEqual({ ok: true, value: null });
});

/** WCAG 2.2 contrast ratio of two opaque `#RRGGBB` colours. */
function contrast(a: string, b: string): number {
  const lum = (c: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => Number.parseInt(c.slice(i, i + 2), 16) / 255) as [
      number,
      number,
      number,
    ];
    const f = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(bl);
  };
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const themed = (doc: Document) => doc.documentElement.dataset.theme;

test("appearance is chosen, applied and kept", () => {
  const [r, host] = boardsRig();
  r.desk.setAppearance("dark");
  // Dark at first.
  expect(themed(r.doc)).toBe("dark");
  showAppearance(r.desk);
  expect(r.desk.pane).toEqual({ pane: "appearance" });
  expect(r.find("appearance-dark")?.textContent).toContain("Dark ✓");
  r.click("appearance-light");
  expect(themed(r.doc)).toBe("light");
  expect(host.kept).toEqual(["light"]);
  expect(r.find("appearance-light")?.textContent).toContain("Light ✓");
  // As the system: whatever the window is.
  r.click("appearance-system");
  expect(themed(r.doc)).toBe(AppearanceState.systemLight(r.doc) ? "light" : "dark");
  expect(host.kept.at(-1)).toBe("system");
  // Back to dark.
  r.click("appearance-dark");
  expect(themed(r.doc)).toBe("dark");
  // The locked Send ("Keeping…") reads in Light: chip text on the chip; and
  // text on the tint (WCAG 2.2 contrast of the declared colours).
  const light = (role: Role) => colour(role, true);
  expect(contrast(light("soft"), light("chip"))).toBeGreaterThanOrEqual(4.5);
  expect(contrast(light("on-tint"), light("tint"))).toBeGreaterThanOrEqual(4.5);
});

test("a choice the network process could not keep is said, and still applies", async () => {
  const [r, host] = boardsRig();
  showAppearance(r.desk);
  host.keptAnswer = { ok: false, why: "cannot save /x/appearance.json: not a directory" };
  r.click("appearance-light");
  await settle();
  expect(themed(r.doc)).toBe("light");
  expect(r.find("appearance-note")?.textContent).toStartWith("Not kept");
  // The next choice starts without the note, and is kept.
  host.keptAnswer = { ok: true, value: null };
  r.click("appearance-dark");
  expect(r.find("appearance-note")).toBeNull();
  await settle();
  expect(r.find("appearance-note")).toBeNull();
  // What the network process read at the start is the choice.
  r.desk.setAppearance("light");
  expect([r.desk.boards.appearance.chosen, themed(r.doc)]).toEqual(["light", "light"]);
  r.desk.setAppearance("sepia");
  expect(r.desk.boards.appearance.chosen).toBe("dark");
});
