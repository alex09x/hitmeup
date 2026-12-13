/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The systemd user unit, as a pure function of the spec.

import { assertSpec, environmentEntries, type ServiceSpec } from "./spec.ts";

function noControl(text: string): string {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f)
      throw new Error("a unit value must not hold control characters");
  }
  return text;
}

/**
 * One word of a systemd command line or assignment: in double quotes, with
 * backslash and quote escaped and `%` doubled (unit specifiers). In ExecStart
 * `$` is doubled as well, so it is not an environment substitution.
 */
export function quoteUnit(text: string, execStart = false): string {
  let out = noControl(text).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  if (execStart) out = out.replaceAll("$", "$$$$");
  return `"${out}"`;
}

export function renderUnit(spec: ServiceSpec): string {
  assertSpec(spec);
  const env = environmentEntries(spec.environment);
  const log = `append:${noControl(spec.logPath).replaceAll("%", "%%")}`;
  const lines = [
    "[Unit]",
    `Description=${noControl(spec.description ?? spec.label)}`,
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${spec.programArguments.map((a) => quoteUnit(a, true)).join(" ")}`,
    ...(spec.workingDirectory === undefined
      ? []
      : [`WorkingDirectory=${noControl(spec.workingDirectory).replaceAll("%", "%%")}`]),
    ...env.map(([k, v]) => `Environment=${quoteUnit(`${k}=${v}`)}`),
    "Restart=always",
    "RestartSec=10",
    "LimitNOFILE=65536",
    ...(spec.logByProgram === true ? [] : [`StandardOutput=${log}`, `StandardError=${log}`]),
    "",
    "[Install]",
    "WantedBy=default.target",
  ];
  return `${lines.join("\n")}\n`;
}
