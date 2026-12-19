import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { LangMode } from "./transcript.ts";

export interface VoiceConfig {
  language: LangMode;
  shortcut?: string;
}

const DEFAULT_CONFIG: VoiceConfig = { language: "auto" };

function isLangMode(value: unknown): value is LangMode {
  return value === "auto" || value === "zh" || value === "en";
}

export function agentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  return override || path.join(os.homedir(), ".pi", "agent");
}

export function configPath(): string {
  return path.join(agentDir(), "pi-mac-voice.json");
}

export function loadConfig(): VoiceConfig {
  try {
    const raw = fs.readFileSync(configPath(), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return { ...DEFAULT_CONFIG };
    const record = parsed as Record<string, unknown>;
    const config: VoiceConfig = {
      language: isLangMode(record.language) ? record.language : "auto",
    };
    if (typeof record.shortcut === "string" && record.shortcut.trim()) {
      config.shortcut = record.shortcut.trim();
    }
    return config;
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(config: VoiceConfig): void {
  const dir = agentDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`);
}
