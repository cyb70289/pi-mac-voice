/**
 * The listening screen shown while the kid speaks. It replaces the editor
 * until the session ends, so stray typing cannot corrupt or submit anything.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { ensureHelperBinary, startStt, type SttProcess } from "./helper.ts";
import type { HelperEvent } from "./protocol.ts";
import { cycleLanguageMode, modeLabel, type LangMode } from "./transcript.ts";
import { createInitialState, finalResult, reduceEvent, type VoiceState } from "./voice-state.ts";

export interface VoiceResult {
  text: string;
  lang: string | null;
  reason: string;
}

export interface VoiceSessionOptions {
  mode: LangMode;
  shortcut: string;
  maxSeconds?: number;
  silenceMs?: number;
  noSpeechMs?: number;
  ensureBinary?: () => Promise<string>;
}

interface TuiLike {
  requestRender(): void;
}

type DoneCallback = (result: VoiceResult | null) => void;

const DEFAULT_MAX_SECONDS = 60;
const METER_WIDTH = 18;

function debugLogPath(): string {
  return path.join(os.homedir(), ".cache", "pi-mac-voice", "last-session.log");
}

function resetDebugLog(): void {
  try {
    const file = debugLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${new Date().toISOString()} session-start\n`);
  } catch {
    // logging must never break voice input
  }
}

function appendDebugLog(line: string): void {
  try {
    const file = debugLogPath();
    const stat = fs.statSync(file);
    if (stat.size > 262_144) return;
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // ignore
  }
}

function safeMatch(data: string, key: string): boolean {
  try {
    return matchesKey(data, key as Parameters<typeof matchesKey>[1]);
  } catch {
    return false;
  }
}

function wrapText(text: string, width: number): string[] {
  const max = Math.max(4, width);
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (!paragraph) {
      lines.push("");
      continue;
    }
    let current = "";
    for (const ch of Array.from(paragraph)) {
      const candidate = current + ch;
      if (current && visibleWidth(candidate) > max) {
        lines.push(current);
        current = ch;
      } else {
        current = candidate;
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

function errorHint(code: string): string[] {
  switch (code) {
    case "mic-denied":
    case "mic-restricted":
      return [
        "请在 系统设置 → 隐私与安全性 → 麦克风 中允许终端应用使用麦克风，然后重试。",
        "Allow your terminal app in System Settings → Privacy & Security → Microphone, then retry.",
      ];
    case "assets":
      return [
        "语音模型下载失败，请检查网络后重试。",
        "Could not download the speech model. Check your network and try again.",
      ];
    case "unsupported":
    case "unsupported-locale":
      return [
        "语音输入需要 macOS 26 或更新版本。",
        "Voice input needs macOS 26 or later.",
      ];
    case "helper":
      return [
        "语音组件编译或启动失败（需要 Xcode Command Line Tools）。",
        "Voice helper failed to build or start (needs Xcode Command Line Tools).",
      ];
    case "crashed":
      return [
        "语音识别意外停止，请再试一次。",
        "Speech recognition stopped unexpectedly. Please try again.",
      ];
    default:
      return [
        "请再试一次；如果一直失败，运行 /voice setup 检查环境。",
        "Try again; if it keeps failing, run /voice setup.",
      ];
  }
}

export class VoiceSession {
  private readonly theme: Theme;
  private readonly tui: TuiLike;
  private readonly done: DoneCallback;
  private readonly options: VoiceSessionOptions;

  private state: VoiceState;
  private child: SttProcess | null = null;
  private generation = 0;
  private finished = false;
  private finishRequested = false;
  private finishTimer: ReturnType<typeof setTimeout> | null = null;
  private hardTimer: ReturnType<typeof setTimeout> | null = null;

  private version = 0;
  private cachedVersion = -1;
  private cachedWidth = 0;
  private cachedLines: string[] | null = null;

  constructor(args: {
    tui: TuiLike;
    theme: Theme;
    done: DoneCallback;
    options: VoiceSessionOptions;
  }) {
    this.tui = args.tui;
    this.theme = args.theme;
    this.done = args.done;
    this.options = args.options;
    this.state = createInitialState(args.options.mode);
    resetDebugLog();
    appendDebugLog(`mode=${args.options.mode} shortcut=${args.options.shortcut}`);
    void this.begin();
  }

  // MARK: - Lifecycle

  private bump(): void {
    this.version++;
    this.cachedLines = null;
    this.tui.requestRender();
  }

  private setState(next: VoiceState): void {
    this.state = next;
    this.bump();
  }

  private async begin(): Promise<void> {
    const gen = ++this.generation;
    try {
      const binary = await (this.options.ensureBinary ?? ensureHelperBinary)();
      if (this.finished || gen !== this.generation) return;
      this.spawn(binary, gen);
    } catch (error) {
      if (this.finished || gen !== this.generation) return;
      const message = error instanceof Error ? error.message : String(error);
      this.setState({ ...this.state, phase: "error", error: { code: "helper", message } });
    }
  }

  private spawn(binary: string, gen: number): void {
    const maxSeconds = this.options.maxSeconds ?? DEFAULT_MAX_SECONDS;
    const child = startStt(binary, {
      mode: this.state.mode,
      maxSeconds,
      silenceMs: this.options.silenceMs ?? 2000,
      noSpeechMs: this.options.noSpeechMs ?? 12000,
      onEvent: (event) => this.onHelperEvent(gen, event),
      onExit: (code, signal) => this.onHelperExit(gen, code, signal),
    });
    this.child = child;

    // Safety net in case the helper hangs past its own maximum duration.
    this.hardTimer = setTimeout(() => {
      if (gen !== this.generation || this.finished) return;
      this.finishWithFallback("timeout");
    }, (maxSeconds + 20) * 1000);
    this.hardTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.finishTimer) clearTimeout(this.finishTimer);
    if (this.hardTimer) clearTimeout(this.hardTimer);
    this.finishTimer = null;
    this.hardTimer = null;
  }

  private onHelperEvent(gen: number, event: HelperEvent): void {
    if (this.finished || gen !== this.generation) return;
    appendDebugLog(`event ${JSON.stringify(event)}`);

    this.state = reduceEvent(this.state, event);

    if (event.type === "done") {
      const result = finalResult(this.state);
      if (result) {
        this.complete({ text: result.text, lang: result.lang, reason: result.reason });
      } else {
        this.finishWithFallback("signal");
      }
      return;
    }
    this.bump();
  }

  private onHelperExit(gen: number, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finished || gen !== this.generation) return;
    this.clearTimers();
    if (this.state.error || this.state.done) {
      this.bump();
      return;
    }
    if (this.finishRequested) {
      this.finishWithFallback("signal");
      return;
    }
    const stderr = this.child?.readStderr().trim() ?? "";
    const message = stderr || `voice helper exited unexpectedly (${code ?? signal ?? "unknown"})`;
    appendDebugLog(`helper-exit code=${code} signal=${signal} stderr=${stderr.slice(0, 2000)}`);
    this.setState({ ...this.state, phase: "error", error: { code: "crashed", message } });
  }

  private complete(result: VoiceResult | null): void {
    if (this.finished) return;
    appendDebugLog(`complete ${JSON.stringify(result)}`);
    this.finished = true;
    this.clearTimers();
    const child = this.child;
    this.child = null;
    try {
      child?.kill();
    } catch {
      // ignore
    }
    this.done(result);
  }

  /** Called when the session ends; releases the helper without calling done(). */
  abort(): void {
    if (this.finished) return;
    this.finished = true;
    this.clearTimers();
    const child = this.child;
    this.child = null;
    try {
      child?.kill();
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.abort();
  }

  // MARK: - Key handling

  handleInput(data: string): void {
    if (this.finished) return;

    if (this.state.phase === "error") {
      if (
        safeMatch(data, "enter") ||
        safeMatch(data, "escape") ||
        safeMatch(data, "ctrl+c") ||
        safeMatch(data, this.options.shortcut)
      ) {
        this.complete(null);
      }
      return;
    }

    if (safeMatch(data, "escape") || safeMatch(data, "ctrl+c")) {
      this.cancel();
      return;
    }

    if (
      this.state.phase === "listening" ||
      this.state.phase === "preparing" ||
      this.state.phase === "downloading"
    ) {
      if (safeMatch(data, "tab")) {
        this.switchLanguage();
        return;
      }
    }

    if (this.state.phase === "listening") {
      if (safeMatch(data, "enter") || safeMatch(data, this.options.shortcut)) {
        this.finishNow();
      }
    }
    // Everything else is swallowed on purpose while listening.
  }

  private cancel(): void {
    if (this.finished) return;
    const child = this.child;
    try {
      child?.cancel();
    } catch {
      // ignore
    }
    const killTimer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        // ignore
      }
    }, 300);
    killTimer.unref?.();
    this.complete(null);
  }

  private finishNow(): void {
    if (this.finished || this.state.phase !== "listening") return;
    this.finishRequested = true;
    this.state = { ...this.state, phase: "finishing" };
    this.bump();
    try {
      this.child?.stop();
    } catch {
      // ignore
    }
    this.finishTimer = setTimeout(() => {
      if (this.finished) return;
      this.finishWithFallback("timeout");
    }, 2500);
    this.finishTimer.unref?.();
  }

  private finishWithFallback(reason: string): void {
    if (this.finished) return;
    const text = this.state.displayText;
    const lang = this.state.displayLang;
    try {
      this.child?.kill();
    } catch {
      // ignore
    }
    this.complete({ text, lang, reason: text ? reason : "empty" });
  }

  private switchLanguage(): void {
    if (this.finished) return;
    if (this.state.phase === "finishing" || this.state.phase === "error") return;

    const mode = cycleLanguageMode(this.state.mode);
    this.generation++;
    this.clearTimers();
    const child = this.child;
    this.child = null;
    try {
      child?.kill();
    } catch {
      // ignore
    }
    this.finishRequested = false;
    this.state = createInitialState(mode);
    this.bump();
    void this.begin();
  }

  // MARK: - Rendering

  invalidate(): void {
    this.cachedLines = null;
    this.cachedVersion = -1;
    this.cachedWidth = 0;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(20, width);
    if (this.cachedLines && this.cachedWidth === safeWidth && this.cachedVersion === this.version) {
      return this.cachedLines;
    }
    const lines = this.buildLines(safeWidth);
    this.cachedLines = lines.map((line) => truncateToWidth(line, safeWidth));
    this.cachedWidth = safeWidth;
    this.cachedVersion = this.version;
    return this.cachedLines;
  }

  private headerLine(width: number, plainTitle: string, styledTitle: string): string {
    const badge = `[${modeLabel(this.state.mode)}]`;
    const pad = Math.max(1, width - visibleWidth(plainTitle) - visibleWidth(badge));
    return truncateToWidth(`${styledTitle}${" ".repeat(pad)}${this.theme.fg("accent", badge)}`, width);
  }

  private meterLine(): string {
    const t = this.theme;
    const fraction = Math.max(0, Math.min(1, (this.state.levelDb + 60) / 45));
    const filled = Math.round(fraction * METER_WIDTH);
    const bar = t.fg("accent", "█".repeat(filled)) + t.fg("dim", "░".repeat(METER_WIDTH - filled));
    const status = this.state.speechDetected
      ? t.fg("success", "● 听到了 · Hearing you")
      : t.fg("muted", "○ 请说话 · Listening");
    return `  ${bar}  ${status}`;
  }

  private textLines(width: number, styled: boolean): string[] {
    const t = this.theme;
    if (!this.state.displayText) {
      return [`  ${t.fg("dim", "对着麦克风说话… Say something…")}`];
    }
    return wrapText(this.state.displayText, width - 6).map((line) => {
      const content = `  ${line}`;
      return styled ? t.fg("accent", t.bold(content)) : t.fg("accent", content);
    });
  }

  private buildLines(width: number): string[] {
    const t = this.theme;
    const state = this.state;
    const out: string[] = [];

    if (state.phase === "error" && state.error) {
      out.push(t.fg("warning", "⚠️  语音输入暂时不可用 · Voice input unavailable"));
      out.push("");
      const detail = `${state.error.code}: ${state.error.message}`;
      for (const line of wrapText(detail, width - 4)) out.push(`  ${t.fg("error", line)}`);
      out.push("");
      for (const hint of errorHint(state.error.code)) {
        for (const line of wrapText(hint, width - 4)) out.push(`  ${t.fg("dim", line)}`);
      }
      out.push("");
      out.push(`  ${t.fg("muted", "按 Enter 或 Esc 返回 · Press Enter or Esc to go back")}`);
      return out;
    }

    if (state.phase === "downloading") {
      const titlePlain = "📥 正在准备语音模型 · Preparing speech model";
      out.push(this.headerLine(width, titlePlain, t.bold(t.fg("accent", titlePlain))));
      out.push("");
      const lang = state.download?.lang ?? "";
      const langName = lang === "en-US" ? "English" : lang.startsWith("zh") ? "中文" : lang;
      const pct = Math.round((state.download?.value ?? 0) * 100);
      out.push(`  ${t.fg("text", `正在下载 ${langName} 语音模型 · Downloading ${langName} speech model  ${pct}%`)}`);
      const barWidth = Math.max(10, Math.min(30, width - 6));
      const filled = Math.round((pct / 100) * barWidth);
      out.push(
        `  ${t.fg("accent", "█".repeat(filled))}${t.fg("dim", "░".repeat(barWidth - filled))}`,
      );
      out.push(`  ${t.fg("dim", "第一次需要下载，之后完全离线 · One-time download, then fully offline")}`);
      out.push("");
      out.push(`  ${t.fg("dim", "Esc 取消 · Cancel")}`);
      return out;
    }

    if (state.phase === "preparing") {
      const titlePlain = "🎤 正在准备语音识别… Preparing…";
      out.push(this.headerLine(width, titlePlain, t.bold(t.fg("accent", titlePlain))));
      out.push("");
      out.push(`  ${t.fg("muted", "请稍等… One moment…")}`);
      out.push("");
      out.push(`  ${t.fg("dim", "Esc 取消 · Cancel")}`);
      return out;
    }

    if (state.phase === "finishing") {
      const titlePlain = "✨ 正在整理文字… Finishing…";
      out.push(this.headerLine(width, titlePlain, t.bold(t.fg("accent", titlePlain))));
      out.push("");
      for (const line of this.textLines(width, false)) out.push(line);
      return out;
    }

    // Listening
    const titlePlain = "🎤 说话吧 · Speak now";
    out.push(this.headerLine(width, titlePlain, t.bold(t.fg("accent", titlePlain))));
    out.push("");
    out.push(this.meterLine());
    out.push("");
    for (const line of this.textLines(width, true)) out.push(line);
    out.push("");
    out.push(
      `  ${t.fg("dim", `说完停顿一下会自动结束 · Enter 完成 · Esc 取消 · Tab 切换语言`)}`,
    );
    out.push(`  ${t.fg("dim", "Pause to finish automatically · Tab language · Esc cancel")}`);
    return out;
  }
}
