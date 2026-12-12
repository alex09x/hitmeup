/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Browser modules import each other by their compiled public names. In Bun
// tests the modules that keep drafts and follow the web version, and the
// route texts of the detail screen and the agents settings, resolve to their TypeScript sources, for
// every test that loads a module using them.
import {plugin} from "bun";
import {resolve} from "node:path";

const shared = ["web-version", "reload-guard", "draft-store", "form-drafts", "version-banner", "route-text", "pending-sends", "agents-api", "agents-limits", "agents-editor", "agents-card", "agents-forms", "agents", "run-activity", "run-overview", "worker-ui", "rules", "rules-parts", "work-settings", "main-check-form"];
const source = resolve(import.meta.dir, "../assets/work");
plugin({name: "web-shared-modules", setup(build) {
  build.onResolve({filter: new RegExp("(^|/)(" + shared.join("|") + ")\\.mjs$")}, args => {
    const name = args.path.split("/").pop()!.replace(/\.mjs$/, ".ts");
    return {path: resolve(source, name)};
  });
}});
