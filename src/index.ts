/**
 * pi-mac-voice — native macOS voice input for the Pi editor.
 *
 * One key opens a listening screen, speech is transcribed on-device with
 * Apple's SpeechAnalyzer, auto-stops on pause, and the text is inserted into
 * the editor. It never auto-sends.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { loadConfig } from "./config.ts";
import { ensureHelperBinary, isSupportedPlatform, runSetup } from "./helper.ts";
import { insertSpacingFor } from "./transcript.ts";
import { VoiceSession, type VoiceResult } from "./voice-ui.ts";

const DEFAULT_SHORTCUT = "ctrl+q";

interface EditorLike {
  getCursor?: () => { line: number; col: number };
  getLines?: () => string[];
}

function cursorContext(component: unknown): { before: string; after: string } | null {
  const editor = component as EditorLike | null;
  if (!editor || typeof editor.getCursor !== "function" || typeof editor.getLines !== "function") {
    return null;
  }
  try {
    const { line, col } = editor.getCursor();
    const current = editor.getLines()[line] ?? "";
    return { before: current.slice(0, col), after: current.slice(col) };
  } catch {
    return null;
  }
}

export default function (pi: ExtensionAPI) {
  const shortcut = process.env.PI_VOICE_KEY?.trim() || loadConfig().shortcut || DEFAULT_SHORTCUT;
  let active: VoiceSession | null = null;

  async function startVoice(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("Voice input needs the interactive TUI", "warning");
      return;
    }
    if (active) return;

    const platform = isSupportedPlatform();
    if (!platform.ok) {
      ctx.ui.notify(
        `Voice input requires macOS 26 or later (${platform.reason})`,
        "error",
      );
      return;
    }

    let editorComponent: unknown = null;
    try {
      const result = await ctx.ui.custom<VoiceResult | null>(
        (tui, theme, _keybindings, done) => {
          editorComponent = tui.getFocusedComponent();
          const session = new VoiceSession({
            tui,
            theme,
            done,
            options: { shortcut },
          });
          active = session;
          return session;
        },
        {
          overlay: true,
          overlayOptions: { anchor: "center", width: "80%", minWidth: 50, maxHeight: "80%" },
          blocked: { kind: "question", message: "🎤 Voice input" },
        },
      );

      if (result?.text) {
        const text = result.text.trim();
        if (text) {
          const context = cursorContext(editorComponent);
          const { prefix, suffix } = context
            ? insertSpacingFor(context.before, context.after, text)
            : insertSpacingFor(ctx.ui.getEditorText(), "", text);
          ctx.ui.pasteToEditor(prefix + text + suffix);
        }
      } else if (result?.reason === "nospeech") {
        ctx.ui.notify("Didn't hear anything — try again", "warning");
      } else if (result?.reason === "empty") {
        ctx.ui.notify("No speech recognized — try again", "warning");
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
      ctx.ui.notify(`Voice helper failed: ${message}`, "error");
      return;
    }

    if (ctx.mode === "tui") {
      ctx.ui.setStatus("voice-setup", "🎤 Checking microphone and models…");
    }
    const result = await runSetup(binary, (event) => {
      if (ctx.mode !== "tui") return;
      if (event.type === "permission" && event.status === "authorized") {
        ctx.ui.setStatus("voice-setup", "🎤 Microphone ready");
      } else if (event.type === "assets" && event.status === "downloading") {
        ctx.ui.setStatus("voice-setup", `📥 Downloading ${event.lang} speech model…`);
      } else if (event.type === "download-progress") {
        ctx.ui.setStatus(
          "voice-setup",
          `📥 Downloading ${event.lang} speech model ${Math.round(event.value * 100)}%…`,
        );
      } else if (event.type === "assets" && event.status === "installed") {
        ctx.ui.setStatus("voice-setup", `✅ ${event.lang} speech model ready`);
      }
    });
    if (ctx.mode === "tui") ctx.ui.setStatus("voice-setup", undefined);

    if (result.ok) {
      ctx.ui.notify(
        `Voice input ready (${result.langs.join(", ") || "zh-CN, en-US"})`,
        "info",
      );
    } else {
      ctx.ui.notify(
        `Voice setup failed (${result.error?.code ?? "internal"}): ${result.error?.message ?? "unknown error"}`,
        "error",
      );
    }
  }

  function showStatus(ctx: ExtensionCommandContext): void {
    const platform = isSupportedPlatform();
    const availability = platform.ok ? "Available" : `Unavailable (${platform.reason})`;
    ctx.ui.notify(`🎤 Voice input ${availability} · Shortcut: ${shortcut}`, "info");
  }

  const registerShortcut = (key: string) => {
    pi.registerShortcut(key as Parameters<ExtensionAPI["registerShortcut"]>[0], {
      description: "🎤 Voice input: speak, auto-stop, insert into editor (never auto-sends)",
      handler: async (ctx) => {
        await startVoice(ctx);
      },
    });
  };

  try {
    registerShortcut(shortcut);
  } catch {
    registerShortcut(DEFAULT_SHORTCUT);
  }

  pi.registerCommand("voice", {
    description: "Voice input (macOS native speech): /voice · /voice setup · /voice status",
    getArgumentCompletions: (prefix: string) => {
      const values = ["setup", "status"];
      const query = prefix.trim().toLowerCase();
      const matches = values.filter((value) => value.startsWith(query));
      return matches.length > 0
        ? matches.map((value) => ({ value, label: value }))
        : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (!arg) {
        await startVoice(ctx);
        return;
      }
      if (arg === "setup") {
        await runVoiceSetup(ctx);
        return;
      }
      if (arg === "status") {
        showStatus(ctx);
        return;
      }
      ctx.ui.notify("Usage: /voice · /voice setup · /voice status", "warning");
    },
  });

  pi.on("session_shutdown", async () => {
    active?.abort();
    active = null;
  });
}
