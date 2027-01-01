/**
 * Pure transcript helpers: normalization, language selection, editor insertion.
 * No runtime dependencies so these can be unit-tested with `node --test`.
 */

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
 * Confidence comes from the recognizer; script affinity breaks ties.
 */
export function selectBestResult(results: ResultEntry[]): Selection | null {
  const candidates = results
    .map((entry) => ({ ...entry, normalized: normalizeTranscript(entry.text) }))
    .filter((entry) => entry.normalized.length > 0);
  if (candidates.length === 0) return null;

  const scored = candidates.map((entry) => {
    let score = clamp01(entry.confidence);
    const hasCjk = CJK_CHAR.test(entry.normalized);
    if (entry.lang === "zh-CN" && hasCjk) score += 0.05;
    if (entry.lang === "en-US" && !hasCjk && /[A-Za-z]/.test(entry.normalized)) score += 0.05;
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

const LATIN = /[A-Za-z0-9]/;

/**
 * Spaces to add around `transcript` when inserting at a cursor whose surrounding
 * editor text is `before` / `after`. Only adds a space when two Latin words
 * would otherwise touch.
 */
export function insertSpacingFor(
  before: string,
  after: string,
  transcript: string,
): { prefix: string; suffix: string } {
  const clean = transcript.trim();
  if (!clean) return { prefix: "", suffix: "" };
  const prefix =
    before && !/\s$/.test(before) && LATIN.test(before.slice(-1)) && LATIN.test(clean.slice(0, 1))
      ? " "
      : "";
  const suffix =
    after && !/^\s/.test(after) && LATIN.test(clean.slice(-1)) && LATIN.test(after.slice(0, 1))
      ? " "
      : "";
  return { prefix, suffix };
}

/** Prefix for appending `transcript` to `existing` editor text. */
export function insertPrefixFor(existing: string, transcript: string): string {
  return insertSpacingFor(existing, "", transcript).prefix;
}

/** Appends a transcript to existing editor text without destroying it. */
export function insertTranscript(existing: string, transcript: string): string {
  const clean = transcript.trim();
  if (!clean) return existing;
  return existing + insertPrefixFor(existing, clean) + clean;
}
