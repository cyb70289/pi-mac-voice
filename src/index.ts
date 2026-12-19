/**
 * pi-mac-voice — native macOS voice input for the Pi editor.
 *
 * Kid-friendly: one key opens a listening screen, speech is transcribed
 * on-device (Apple SpeechAnalyzer), auto-stops on pause, and the text is
 * inserted into the editor. It never auto-sends.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { loadConfig, saveConfig } from "./config.ts";
import { ensureHelperBinary, isSupportedPlatform, runSetup } from "./helper.ts";
import { insertPrefixFor, modeLabel, parseModeArg, type LangMode } from "./transcript.ts";
import { VoiceSession, type VoiceResult } from "./voice-ui.ts";

const DEFAULT_SHORTCUT = "ctrl+q";

export default function (pi: ExtensionAPI) {
  const initialConfig = loadConfig();
  const shortcut = process.env.PI_VOICE_KEY?.trim() || initialConfig.shortcut || DEFAULT_SHORTCUT;
  let active: VoiceSession | null = null;

  async function startVoice(ctx: ExtensionContext, modeOverride?: LangMode): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("语音输入仅支持交互式 TUI · Voice input needs the interactive TUI", "warning");
      return;
    }
    if (active) return;

    const platform = isSupportedPlatform();
    if (!platform.ok) {
      ctx.ui.notify(
        `语音输入需要 macOS 26 或更新版本 · Voice input requires macOS 26 or later (${platform.reason})`,
        "error",
      );
      return;
    }

    const mode = modeOverride ?? loadConfig().language;
    try {
      const result = await ctx.ui.custom<VoiceResult | null>(
        (tui, theme, _keybindings, done) => {
          const session = new VoiceSession({
            tui,
            theme,
            done,
            options: { mode, shortcut },
          });
          active = session;
          return session;
        },
        { blocked: { kind: "question", message: "🎤 Voice input" } },
      );

      if (result?.text) {
        const existing = ctx.ui.getEditorText();
        const prefix = insertPrefixFor(existing, result.text);
        ctx.ui.pasteToEditor(prefix + result.text);
        ctx.ui.notify(
          `已插入语音文字${result.lang ? ` (${result.lang})` : ""}，检查后按 Enter 发送 · Voice text inserted — review, then press Enter`,
          "info",
        );
      } else if (result?.reason === "nospeech") {
        ctx.ui.notify("没有听到声音，再试一次 · Didn't hear anything — try again", "warning");
      } else if (result?.reason === "empty") {
        ctx.ui.notify("没有识别出文字，再试一次 · No speech recognized — try again", "warning");
      }
    } finally {
      active = null;
    }
  }

  async function runVoiceSetup(ctx: ExtensionCommandContext): Promise<void> {
    let binary: string;
    try {
      binary = await ensureHelperBinary((message) => {
        if (ctx.mode === "tui") ctx.ui.setStatus("voice-setup", `🎤 ${message}`);
      });
    } catch (error) {
      if (ctx.mode === "tui") ctx.ui.setStatus("voice-setup", undefined);
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`语音组件准备失败 · Voice helper failed: ${message}`, "error");
      return;
    }

    if (ctx.mode === "tui") ctx.ui.setStatus("voice-setup", "🎤 正在检查麦克风与语音模型… Checking microphone and models…");
    const result = await runSetup(binary, (event) => {
      if (ctx.mode !== "tui") return;
      if (event.type === "permission" && event.status === "authorized") {
        ctx.ui.setStatus("voice-setup", "🎤 麦克风已授权 · Microphone ready");
      } else if (event.type === "assets" && event.status === "downloading") {
        ctx.ui.setStatus("voice-setup", `📥 正在下载语音模型 ${event.lang}… Downloading model…`);
      } else if (event.type === "download-progress") {
        ctx.ui.setStatus(
          "voice-setup",
          `📥 正在下载语音模型 ${event.lang} ${Math.round(event.value * 100)}%…`,
        );
      } else if (event.type === "assets" && event.status === "installed") {
        ctx.ui.setStatus("voice-setup", `✅ 语音模型 ${event.lang} 已就绪`);
      }
    });
    if (ctx.mode === "tui") ctx.ui.setStatus("voice-setup", undefined);

    if (result.ok) {
      ctx.ui.notify(
        `语音输入已就绪 (${result.langs.join(", ") || "zh-CN, en-US"}) · Voice input ready`,
        "info",
      );
    } else {
      ctx.ui.notify(
        `语音设置失败 · Voice setup failed (${result.error?.code ?? "internal"}): ${result.error?.message ?? "unknown error"}`,
        "error",
      );
    }
  }

  function showStatus(ctx: ExtensionCommandContext): void {
    const config = loadConfig();
    const platform = isSupportedPlatform();
    const availability = platform.ok ? "可用 Available" : `不可用 Unavailable (${platform.reason})`;
    ctx.ui.notify(
      `🎤 语音输入 ${availability} · 语言 Language: ${modeLabel(config.language)} · 快捷键 Shortcut: ${shortcut}`,
      "info",
    );
  }

  try {
    pi.registerShortcut(shortcut, {
      description: "🎤 Voice input: speak, auto-stop, insert into editor (never auto-sends)",
      handler: async (ctx) => {
        await startVoice(ctx);
      },
    });
  } catch {
    pi.registerShortcut(DEFAULT_SHORTCUT, {
      description: "🎤 Voice input: speak, auto-stop, insert into editor (never auto-sends)",
      handler: async (ctx) => {
        await startVoice(ctx);
      },
    });
  }

  pi.registerCommand("voice", {
    description: "Voice input (macOS on-device): /voice [auto|zh|en] · /voice setup · /voice status",
    getArgumentCompletions: (prefix: string) => {
      const values = ["auto", "zh", "en", "setup", "status"];
      const query = prefix.trim().toLowerCase();
      const matches = values.filter((value) => value.startsWith(query));
      return matches.length > 0
        ? matches.map((value) => ({ value, label: value }))
        : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (!arg) {
        await startVoice(ctx);
        return;
      }

      const lowered = arg.toLowerCase();
      if (lowered === "setup") {
        await runVoiceSetup(ctx);
        return;
      }
      if (lowered === "status") {
        showStatus(ctx);
        return;
      }

      const mode = parseModeArg(arg);
      if (mode) {
        const config = loadConfig();
        saveConfig({ ...config, language: mode });
        ctx.ui.notify(
          `语音语言已设为 ${modeLabel(mode)} · Voice language set to ${modeLabel(mode)}`,
          "info",
        );
        return;
      }

      ctx.ui.notify(
        "用法 Usage: /voice [auto|zh|en] · /voice setup · /voice status",
        "warning",
      );
    },
  });

  pi.on("session_shutdown", async () => {
    active?.abort();
    active = null;
  });
}
