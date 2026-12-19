/**
 * Builds (once) and runs the native Swift speech helper.
 * Uses only macOS system frameworks through /usr/bin/swiftc — no third-party
 * packages and no runtime network access.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLineParser, type HelperEvent } from "./protocol.ts";

export class HelperError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HelperError";
    this.code = code;
  }
}

/** macOS 26+ (SpeechAnalyzer) on a Mac. */
export function isSupportedPlatform(): { ok: boolean; reason?: string } {
  if (process.platform !== "darwin") {
    return { ok: false, reason: "macOS only" };
  }
  const major = Number.parseInt(os.release().split(".")[0] ?? "0", 10);
  if (!Number.isFinite(major) || major < 25) {
    return { ok: false, reason: "requires macOS 26 or later" };
  }
  return { ok: true };
}

export function helperSourcePath(): string {
  return fileURLToPath(new URL("../native/stt.swift", import.meta.url));
}

export function cacheDir(): string {
  const candidates = [
    path.join(os.homedir(), ".cache", "pi-mac-voice"),
    path.join(os.tmpdir(), "pi-mac-voice"),
  ];
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {
      // try next
    }
  }
  throw new HelperError("helper", "no writable cache directory for the voice helper");
}

function runProcess(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 65536) stderr = stderr.slice(-32768);
    });

    const finish = (code: number | null) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };
    child.on("error", (error) => {
      stderr += `\n${error.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

let helperPromise: Promise<string> | null = null;

/** Compiles the Swift helper once per source hash and returns the binary path. */
export function ensureHelperBinary(log?: (message: string) => void): Promise<string> {
  if (!helperPromise) {
    helperPromise = buildHelper(log).catch((error) => {
      helperPromise = null;
      throw error;
    });
  }
  return helperPromise;
}

async function buildHelper(log?: (message: string) => void): Promise<string> {
  const source = helperSourcePath();
  const sourceText = fs.readFileSync(source, "utf8");
  const hash = crypto
    .createHash("sha256")
    .update(sourceText)
    .update(process.arch)
    .digest("hex")
    .slice(0, 12);

  const dir = cacheDir();
  const target = path.join(dir, `stt-${hash}`);
  try {
    fs.accessSync(target, fs.constants.X_OK);
    pruneCache(dir, target);
    return target;
  } catch {
    // not built yet
  }

  const swiftc = "/usr/bin/swiftc";
  if (!fs.existsSync(swiftc)) {
    throw new HelperError(
      "helper",
      "swiftc not found — install Xcode Command Line Tools: xcode-select --install",
    );
  }

  log?.("compiling voice helper…");
  // Build in a temporary directory so Swift's ~78 MB module cache and the
  // intermediate binary are removed afterwards. Only the final helper stays.
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mac-voice-build-"));
  const tmpBinary = path.join(buildDir, "stt");
  try {
    const args = [
      "-O",
      "-parse-as-library",
      "-module-cache-path",
      path.join(buildDir, "module-cache"),
      source,
      "-o",
      tmpBinary,
    ];
    const result = await runProcess(swiftc, args, 120_000);
    if (result.timedOut) {
      throw new HelperError("helper", "compiling the voice helper timed out");
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim().split("\n").slice(-6).join("\n");
      throw new HelperError("helper", `failed to compile the voice helper:\n${detail}`);
    }
    fs.chmodSync(tmpBinary, 0o755);
    fs.renameSync(tmpBinary, target);
  } finally {
    try {
      fs.rmSync(buildDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  pruneCache(dir, target);
  return target;
}

/** Removes stale helper binaries and the legacy compiler cache from older versions. */
function pruneCache(dir: string, keep: string): void {
  try {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (full === keep) continue;
      if (entry.startsWith("stt-") || entry === "module-cache") {
        try {
          fs.rmSync(full, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

export interface SttOptions {
  maxSeconds?: number;
  silenceMs?: number;
  noSpeechMs?: number;
  onEvent: (event: HelperEvent) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  onStderr?: (text: string) => void;
}

export interface SttProcess {
  readonly pid: number | undefined;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readStderr(): string;
  /** Finish now and keep the recognized text (SIGTERM). */
  stop(): void;
  /** Abort and discard (SIGINT). */
  cancel(): void;
  /** Immediate termination. */
  kill(): void;
}

export function startStt(binary: string, options: SttOptions): SttProcess {
  const args = [
    "--max-seconds",
    String(options.maxSeconds ?? 60),
    "--silence-ms",
    String(options.silenceMs ?? 2000),
    "--no-speech-ms",
    String(options.noSpeechMs ?? 12000),
  ];
  return runHelper(binary, args, options);
}

function runHelper(binary: string, args: string[], options: SttOptions): SttProcess {
  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
  const parser = createLineParser((event) => options.onEvent(event));
  let stderr = "";
  let settled = false;

  let resolveExit!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    resolveExit = resolve;
  });

  const settle = (code: number | null, signal: NodeJS.Signals | null) => {
    if (settled) return;
    settled = true;
    parser.flush();
    resolveExit({ code, signal });
    options.onExit?.(code, signal);
  };

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => parser.push(chunk));
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
    if (stderr.length > 16384) stderr = stderr.slice(-8192);
    options.onStderr?.(chunk);
  });
  child.on("error", (error) => {
    stderr += `${error.message}\n`;
    options.onEvent({ type: "error", code: "spawn", message: error.message });
    settle(null, null);
  });
  child.on("close", (code, signal) => settle(code, signal));

  const send = (signal: NodeJS.Signals) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  };

  return {
    pid: child.pid,
    exited,
    readStderr: () => stderr,
    stop: () => send("SIGTERM"),
    cancel: () => send("SIGINT"),
    kill: () => send("SIGKILL"),
  };
}

export interface SetupResult {
  ok: boolean;
  langs: string[];
  error?: { code: string; message: string };
  stderr: string;
}

/** Runs the helper in `--setup` mode: permission check + speech model download. */
export function runSetup(binary: string, onEvent: (event: HelperEvent) => void): Promise<SetupResult> {
  return new Promise((resolve) => {
    let ok = false;
    let langs: string[] = [];
    let error: { code: string; message: string } | undefined;
    let stderr = "";
    let settled = false;

    const handle = runHelper(binary, ["--setup"], {
      onEvent: (event) => {
        onEvent(event);
        if (event.type === "setup") {
          ok = event.ok;
          langs = event.langs;
        }
        if (event.type === "error") error = { code: event.code, message: event.message };
      },
      onStderr: (text) => {
        stderr += text;
      },
    });

    handle.exited.then(() => {
      if (settled) return;
      settled = true;
      const finalOk = ok && !error;
      resolve({ ok: finalOk, langs, error: error ?? (finalOk ? undefined : { code: "internal", message: stderr.trim() || "setup failed" }), stderr });
    });
  });
}
