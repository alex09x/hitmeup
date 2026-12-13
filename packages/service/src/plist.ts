/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The launchd agent plist, as a pure function of the spec.

import { assertSpec, environmentEntries, type ServiceSpec } from "./spec.ts";

export function xmlEscape(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

const str = (indent: string, value: string): string =>
  `${indent}<string>${xmlEscape(value)}</string>`;

export function renderPlist(spec: ServiceSpec): string {
  assertSpec(spec);
  const env = environmentEntries(spec.environment);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    str("  ", spec.label),
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...spec.programArguments.map((a) => str("    ", a)),
    "  </array>",
    ...(spec.workingDirectory === undefined
      ? []
      : ["  <key>WorkingDirectory</key>", str("  ", spec.workingDirectory)]),
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...env.flatMap(([k, v]) => [`    <key>${xmlEscape(k)}</key>`, str("    ", v)]),
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>ThrottleInterval</key>",
    "  <integer>10</integer>",
    "  <key>ExitTimeOut</key>",
    "  <integer>30</integer>",
    "  <key>SoftResourceLimits</key>",
    "  <dict>",
    "    <key>NumberOfFiles</key>",
    "    <integer>65536</integer>",
    "  </dict>",
    ...(spec.logByProgram === true
      ? []
      : [
          "  <key>StandardOutPath</key>",
          str("  ", spec.logPath),
          "  <key>StandardErrorPath</key>",
          str("  ", spec.logPath),
        ]),
    "</dict>",
    "</plist>",
  ];
  return `${lines.join("\n")}\n`;
}
