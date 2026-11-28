/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The part of Electron's API the shell uses, declared here: Electron itself
// is the runtime the app is started with (`bunx electron@45.3.2 dist/app`),
// not a dependency of the workspace.

declare module "electron" {
  export interface IpcMainEvent {
    sender: WebContents;
  }
  interface WebContents {
    send(channel: string, ...args: unknown[]): void;
    on(
      event: "will-navigate" | "will-redirect",
      f: (
        e: { preventDefault(): void },
        url: string,
        isInPlace?: boolean,
        isMainFrame?: boolean,
      ) => void,
    ): void;
    on(event: "render-process-gone" | "did-navigate", f: () => void): void;
    on(
      event: "select-bluetooth-device",
      f: (e: { preventDefault(): void }, devices: unknown[], pick: (id: string) => void) => void,
    ): void;
    setWindowOpenHandler(f: (details: { url: string }) => { action: "deny" }): void;
  }
  export class BrowserWindow {
    constructor(options: Record<string, unknown>);
    readonly webContents: WebContents;
    isDestroyed(): boolean;
    on(event: "closed", f: () => void): void;
    loadFile(path: string): Promise<void>;
    loadURL(url: string, options?: { extraHeaders?: string }): Promise<void>;
    show(): void;
    focus(): void;
    destroy(): void;
  }
  export const app: {
    whenReady(): Promise<void>;
    getAppPath(): string;
    on(event: "window-all-closed", f: () => void): void;
    quit(): void;
  };
  export const ipcMain: {
    on(channel: string, f: (e: IpcMainEvent, ...args: unknown[]) => void): void;
    off(channel: string, f: (e: IpcMainEvent, ...args: unknown[]) => void): void;
    handle(channel: string, f: (e: unknown, ...args: unknown[]) => unknown): void;
    removeHandler(channel: string): void;
  };
  export const ipcRenderer: {
    send(channel: string, ...args: unknown[]): void;
    on(channel: string, f: (e: unknown, ...args: never[]) => void): void;
    invoke(channel: string, ...args: unknown[]): Promise<never>;
  };
  export const contextBridge: { exposeInMainWorld(key: string, api: unknown): void };
  export const shell: { openExternal(url: string): Promise<void> };
  /** A server's certificate as Chromium gives it: PEM, and the one that issued it. */
  export interface Certificate {
    data: string;
    issuerCert?: Certificate;
  }
  export interface CertificateVerifyRequest {
    hostname: string;
    certificate: Certificate;
    /** `net::OK` when Chromium's own check trusts it. */
    verificationResult: string;
  }
  export interface Session {
    closeAllConnections(): Promise<void>;
    setPermissionRequestHandler(
      f: ((wc: unknown, permission: string, answer: (granted: boolean) => void) => void) | null,
    ): void;
    setPermissionCheckHandler(f: ((...args: unknown[]) => boolean) | null): void;
    clearStorageData(): Promise<void>;
    clearCache(): Promise<void>;
    webRequest: {
      onBeforeRequest(
        f: ((details: { url: string }, done: (answer: { cancel: boolean }) => void) => void) | null,
      ): void;
    };
    setCertificateVerifyProc(
      proc: ((req: CertificateVerifyRequest, answer: (code: number) => void) => void) | null,
    ): void;
  }
  export const session: { fromPartition(partition: string): Session };
  export const clipboard: { writeText(text: string): void };
  export const dialog: {
    showOpenDialog(
      win: BrowserWindow,
      o: { properties: string[] },
    ): Promise<{ canceled: boolean; filePaths: string[] }>;
  };
}

declare namespace NodeJS {
  interface Process {
    /** Where a packaged Electron app's resources are. */
    resourcesPath: string;
  }
}
