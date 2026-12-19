/**
 * Pure state machine for a voice session. Receives helper events, produces the
 * view state the listening screen renders and the final result to insert.
 */

import type { HelperEvent } from "./protocol.ts";
import { selectBestResult, type LangMode, type ResultEntry } from "./transcript.ts";

export type VoicePhase = "preparing" | "downloading" | "listening" | "finishing" | "error";

export interface VoiceState {
  mode: LangMode;
  phase: VoicePhase;
  results: Record<string, ResultEntry>;
  displayText: string;
  displayLang: string | null;
  levelDb: number;
  speechDetected: boolean;
  download: { lang: string; value: number } | null;
  error: { code: string; message: string } | null;
  done: { reason: string; text: string; lang: string | null } | null;
}

export function createInitialState(mode: LangMode): VoiceState {
  return {
    mode,
    phase: "preparing",
    results: {},
    displayText: "",
    displayLang: null,
    levelDb: -90,
    speechDetected: false,
    download: null,
    error: null,
    done: null,
  };
}

function recomputeDisplay(state: VoiceState): VoiceState {
  const selection = selectBestResult(Object.values(state.results), state.mode);
  return {
    ...state,
    displayText: selection?.text ?? "",
    displayLang: selection?.lang ?? null,
  };
}

export function reduceEvent(state: VoiceState, event: HelperEvent): VoiceState {
  if (state.error || state.done) return state;

  switch (event.type) {
    case "preparing":
    case "permission":
      return state;

    case "assets": {
      if (event.status === "downloading") {
        const value = state.download?.lang === event.lang ? state.download.value : 0;
        return { ...state, phase: "downloading", download: { lang: event.lang, value } };
      }
      return state;
    }

    case "download-progress":
      return {
        ...state,
        phase: "downloading",
        download: { lang: event.lang, value: Math.min(1, Math.max(0, event.value)) },
      };

    case "ready":
      return {
        ...state,
        phase: "listening",
        download: null,
        speechDetected: false,
        levelDb: -90,
      };

    case "level":
      return { ...state, levelDb: event.db };

    case "speech":
      return { ...state, speechDetected: event.detected };

    case "result": {
      const next = reduceEventResult(state, event);
      return recomputeDisplay(next);
    }

    case "done": {
      const finish = (text: string, lang: string | null): VoiceState => ({
        ...state,
        phase: "finishing",
        done: { reason: event.reason, text, lang },
      });

      if (event.reason === "cancel" || event.reason === "nospeech") {
        return finish("", null);
      }

      const best = selectBestResult(event.results, state.mode);
      if (best) return finish(best.text, best.lang);

      // Fall back to text already streamed (e.g. helper stopped before final results).
      if (state.displayText) return finish(state.displayText, state.displayLang);
      return finish("", null);
    }

    case "error":
      return {
        ...state,
        phase: "error",
        download: null,
        error: { code: event.code, message: event.message },
      };

    case "vad":
    case "setup":
    case "unknown":
      return state;
  }
}

function reduceEventResult(state: VoiceState, event: Extract<HelperEvent, { type: "result" }>): VoiceState {
  if (!event.lang) return state;
  return {
    ...state,
    results: {
      ...state.results,
      [event.lang]: { lang: event.lang, text: event.text, confidence: event.confidence },
    },
  };
}

/** Converts the final state into the session result. */
export function finalResult(state: VoiceState): { reason: string; text: string; lang: string | null } | null {
  if (state.error) return { reason: "error", text: "", lang: null };
  if (!state.done) return null;
  if (state.done.text) return state.done;
  return { ...state.done, reason: state.done.reason === "cancel" ? "cancel" : state.done.reason === "nospeech" ? "nospeech" : "empty" };
}
