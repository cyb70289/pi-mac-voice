/**
 * NDJSON protocol between the native Swift helper and the extension.
 */

import type { ResultEntry } from "./transcript.ts";

export type HelperEvent =
  | { type: "preparing" }
  | { type: "permission"; status: string }
  | { type: "assets"; lang: string; status: string }
  | { type: "download-progress"; lang: string; value: number }
  | { type: "ready"; mode: string; langs: string[] }
  | { type: "level"; db: number; threshold?: number }
  | { type: "vad"; floor: number; threshold: number }
  | { type: "speech"; detected: boolean }
  | { type: "result"; lang: string; text: string; confidence: number }
  | { type: "done"; reason: string; results: ResultEntry[] }
  | { type: "setup"; ok: boolean; langs: string[] }
  | { type: "error"; code: string; message: string }
  | { type: "unknown"; raw: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeResults(value: unknown): ResultEntry[] {
  if (!Array.isArray(value)) return [];
  const results: ResultEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const lang = typeof item.lang === "string" ? item.lang : "";
    const text = typeof item.text === "string" ? item.text : "";
    const confidence = typeof item.confidence === "number" ? item.confidence : 0;
    if (!lang) continue;
    results.push({ lang, text, confidence });
  }
  return results;
}

/** Parses one output line into a typed event. Never throws. */
export function parseHelperEvent(line: string): HelperEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { type: "unknown", raw: trimmed };
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") {
    return { type: "unknown", raw: trimmed };
  }

  switch (parsed.type) {
    case "preparing":
      return { type: "preparing" };
    case "permission":
      return { type: "permission", status: String(parsed.status ?? "") };
    case "assets":
      return { type: "assets", lang: String(parsed.lang ?? ""), status: String(parsed.status ?? "") };
    case "download-progress":
      return {
        type: "download-progress",
        lang: String(parsed.lang ?? ""),
        value: typeof parsed.value === "number" && Number.isFinite(parsed.value) ? parsed.value : 0,
      };
    case "ready":
      return {
        type: "ready",
        mode: String(parsed.mode ?? ""),
        langs: Array.isArray(parsed.langs) ? parsed.langs.map(String) : [],
      };
    case "level": {
      const event: HelperEvent = {
        type: "level",
        db: typeof parsed.db === "number" && Number.isFinite(parsed.db) ? parsed.db : -90,
      };
      if (typeof parsed.threshold === "number" && Number.isFinite(parsed.threshold)) {
        event.threshold = parsed.threshold;
      }
      return event;
    }
    case "vad":
      return {
        type: "vad",
        floor: typeof parsed.floor === "number" ? parsed.floor : 0,
        threshold: typeof parsed.threshold === "number" ? parsed.threshold : 0,
      };
    case "speech":
      return { type: "speech", detected: parsed.detected === true };
    case "result":
      return {
        type: "result",
        lang: String(parsed.lang ?? ""),
        text: typeof parsed.text === "string" ? parsed.text : "",
        confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0,
      };
    case "done":
      return {
        type: "done",
        reason: String(parsed.reason ?? "unknown"),
        results: sanitizeResults(parsed.results),
      };
    case "setup":
      return {
        type: "setup",
        ok: parsed.ok === true,
        langs: Array.isArray(parsed.langs) ? parsed.langs.map(String) : [],
      };
    case "error":
      return {
        type: "error",
        code: String(parsed.code ?? "internal"),
        message: typeof parsed.message === "string" ? parsed.message : "unknown error",
      };
    default:
      return { type: "unknown", raw: trimmed };
  }
}

/**
 * Incremental line parser. Handles chunks split in the middle of a line and
 * multiple lines per chunk.
 */
export function createLineParser(onEvent: (event: HelperEvent) => void): {
  push(chunk: string | Uint8Array): void;
  flush(): void;
} {
  let buffer = "";

  const emitLine = (line: string) => {
    const event = parseHelperEvent(line);
    if (event) onEvent(event);
  };

  return {
    push(chunk: string | Uint8Array): void {
      buffer += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        emitLine(line);
        newlineIndex = buffer.indexOf("\n");
      }
    },
    flush(): void {
      if (buffer.trim()) emitLine(buffer);
      buffer = "";
    },
  };
}
