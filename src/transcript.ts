/**
 * Pure transcript helpers: normalization, language selection, editor insertion.
 * No runtime dependencies so these can be unit-tested with `node --test`.
 */

export type LangMode = "auto" | "zh" | "en";

export interface ResultEntry {
  lang: string;
  text: string;
  confidence: number;
}

export interface Selection {
  text: string;
  lang: string;
  confidence: number;
}

const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CJK_PUNCTUATION = "，。！？、；：（）《》〈〉【】「」『』“”‘’…—～·";
const CJK_PUNCT_CLASS = `[${CJK_PUNCTUATION}]`;

function escapeClass(chars: string): string {
  return chars.replace(/[\\\]^-]/g, "\\$&");
}

/**
 * Cleans raw recognizer output:
 * - collapses whitespace
 * - removes spaces around Chinese punctuation ("什么 ？" -> "什么？")
 * - removes spaces between Chinese characters ("今天 天气" -> "今天天气")
 * Latin words keep their single spaces.
 */
export function normalizeTranscript(raw: string): string {
  let text = raw.replace(/\s+/g, " ").trim();
  if (!text) return "";

  // Remove spaces before/after Chinese punctuation.
  text = text.replace(new RegExp(`\\s+(?=${CJK_PUNCT_CLASS})`, "g"), "");
  text = text.replace(new RegExp(`(?<=${CJK_PUNCT_CLASS})\\s+`, "g"), "");

  // Remove spaces between Chinese characters.
  text = text.replace(/(?<=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g, "");

  return text.replace(/\s+/g, " ").trim();
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Picks the best transcript among language modules.
 * Confidence comes from the recognizer; script affinity and the selected mode
 * break ties.
 */
export function selectBestResult(results: ResultEntry[], mode: LangMode): Selection | null {
  const candidates = results
    .map((entry) => ({ ...entry, normalized: normalizeTranscript(entry.text) }))
    .filter((entry) => entry.normalized.length > 0);
  if (candidates.length === 0) return null;

  const preferred = mode === "zh" ? "zh-CN" : mode === "en" ? "en-US" : null;

  const scored = candidates.map((entry) => {
    let score = clamp01(entry.confidence);
    const hasCjk = CJK_CHAR.test(entry.normalized);
    if (entry.lang === "zh-CN" && hasCjk) score += 0.05;
    if (entry.lang === "en-US" && !hasCjk && /[A-Za-z]/.test(entry.normalized)) score += 0.05;
    if (preferred && entry.lang === preferred) score += 0.15;
    return { ...entry, score };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.lang !== b.lang) return a.lang === "zh-CN" ? -1 : 1;
    return b.normalized.length - a.normalized.length;
  });

  const best = scored[0]!;
  return { text: best.normalized, lang: best.lang, confidence: best.confidence };
}

/**
 * Prefix to insert before `transcript` when appending to `existing` editor
 * text. Only adds a space when two Latin words would otherwise touch.
 */
export function insertPrefixFor(existing: string, transcript: string): string {
  if (!existing || !transcript) return "";
  if (/\s$/.test(existing)) return "";
  return /[A-Za-z0-9]$/.test(existing) && /^[A-Za-z0-9]/.test(transcript) ? " " : "";
}

/** Appends a transcript to existing editor text without destroying it. */
export function insertTranscript(existing: string, transcript: string): string {
  const clean = transcript.trim();
  if (!clean) return existing;
  return existing + insertPrefixFor(existing, clean) + clean;
}

export function cycleLanguageMode(mode: LangMode): LangMode {
  if (mode === "auto") return "zh";
  if (mode === "zh") return "en";
  return "auto";
}

export function modeLabel(mode: LangMode): string {
  if (mode === "zh") return "中文";
  if (mode === "en") return "English";
  return "自动 Auto";
}

export function parseModeArg(value: string): LangMode | null {
  const arg = value.trim().toLowerCase();
  if (arg === "auto" || arg === "自动") return "auto";
  if (arg === "zh" || arg === "zh-cn" || arg === "cn" || arg === "中文") return "zh";
  if (arg === "en" || arg === "en-us" || arg === "english" || arg === "英文") return "en";
  return null;
}
