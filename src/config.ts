import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface VoiceConfig {
  shortcut?: string;
}

function agentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  return override || path.join(os.homedir(), ".pi", "agent");
}

/** Reads the optional shortcut override from ~/.pi/agent/pi-mac-voice.json. */
export function loadConfig(): VoiceConfig {
  try {
    const raw = fs.readFileSync(path.join(agentDir(), "pi-mac-voice.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const record = parsed as Record<string, unknown>;
    return typeof record.shortcut === "string" && record.shortcut.trim()
      ? { shortcut: record.shortcut.trim() }
      : {};
  } catch {
    return {};
  }
}
