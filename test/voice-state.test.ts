import test from "node:test";
import assert from "node:assert/strict";

import { createInitialState, finalResult, reduceEvent } from "../src/voice-state.ts";
import type { HelperEvent } from "../src/protocol.ts";

function apply(state: ReturnType<typeof createInitialState>, ...events: HelperEvent[]) {
  return events.reduce((current, event) => reduceEvent(current, event), state);
}

test("happy path: ready → partial results → done selects the best transcript", () => {
  const state = apply(
    createInitialState("auto"),
    { type: "preparing" },
    { type: "permission", status: "authorized" },
    { type: "ready", mode: "auto", langs: ["zh-CN", "en-US"] },
    { type: "level", db: -35 },
    { type: "speech", detected: true },
    { type: "result", lang: "zh-CN", text: "今天 天气", confidence: 0.9 },
    { type: "result", lang: "en-US", text: "jin tian", confidence: 0.3 },
    { type: "result", lang: "zh-CN", text: "今天 天气 真好 ？", confidence: 0.92 },
  );

  assert.equal(state.phase, "listening");
  assert.equal(state.displayLang, "zh-CN");
  assert.equal(state.displayText, "今天天气真好？");
  assert.equal(state.speechDetected, true);

  const done = reduceEvent(state, {
    type: "done",
    reason: "silence",
    results: [
      { lang: "zh-CN", text: "今天 天气 真好 ？", confidence: 0.92 },
      { lang: "en-US", text: "jin tian zhen hao", confidence: 0.2 },
    ],
  });

  assert.equal(done.done?.reason, "silence");
  assert.equal(done.done?.text, "今天天气真好？");
  assert.equal(done.done?.lang, "zh-CN");
  assert.deepEqual(finalResult(done), { reason: "silence", text: "今天天气真好？", lang: "zh-CN" });
});

test("partial display switches to the higher confidence language", () => {
  const state = apply(
    createInitialState("auto"),
    { type: "ready", mode: "auto", langs: ["zh-CN", "en-US"] },
    { type: "result", lang: "zh-CN", text: "哈喽", confidence: 0.4 },
    { type: "result", lang: "en-US", text: "Hello", confidence: 0.87 },
  );

  assert.equal(state.displayLang, "en-US");
  assert.equal(state.displayText, "Hello");
});

test("download and error states", () => {
  const downloading = apply(
    createInitialState("auto"),
    { type: "preparing" },
    { type: "assets", lang: "zh-CN", status: "downloading" },
    { type: "download-progress", lang: "zh-CN", value: 0.42 },
  );
  assert.equal(downloading.phase, "downloading");
  assert.deepEqual(downloading.download, { lang: "zh-CN", value: 0.42 });

  const failed = reduceEvent(downloading, {
    type: "error",
    code: "assets",
    message: "network down",
  });
  assert.equal(failed.phase, "error");
  assert.deepEqual(failed.error, { code: "assets", message: "network down" });
  assert.deepEqual(finalResult(failed), { reason: "error", text: "", lang: null });

  // Events after a terminal error or done are ignored.
  assert.equal(reduceEvent(failed, { type: "ready", mode: "auto", langs: [] }).phase, "error");
});

test("nospeech and cancel discard any partial text", () => {
  const noSpeech = apply(
    createInitialState("zh"),
    { type: "ready", mode: "zh", langs: ["zh-CN"] },
    { type: "result", lang: "zh-CN", text: "嗯", confidence: 0.4 },
    { type: "done", reason: "nospeech", results: [{ lang: "zh-CN", text: "嗯", confidence: 0.4 }] },
  );
  assert.equal(noSpeech.done?.text, "");
  assert.equal(finalResult(noSpeech)?.reason, "nospeech");

  const cancelled = apply(
    createInitialState("zh"),
    { type: "ready", mode: "zh", langs: ["zh-CN"] },
    { type: "result", lang: "zh-CN", text: "你好", confidence: 0.9 },
    { type: "done", reason: "cancel", results: [] },
  );
  assert.equal(cancelled.done?.text, "");
  assert.equal(finalResult(cancelled)?.reason, "cancel");
});

test("done falls back to streamed text when the helper returns no final results", () => {
  const state = apply(
    createInitialState("zh"),
    { type: "ready", mode: "zh", langs: ["zh-CN"] },
    { type: "result", lang: "zh-CN", text: "你好 世界", confidence: 0.8 },
    { type: "done", reason: "signal", results: [] },
  );
  assert.equal(state.done?.text, "你好世界");
  assert.equal(state.done?.reason, "signal");
});

test("empty done maps to the empty reason", () => {
  const state = apply(
    createInitialState("en"),
    { type: "ready", mode: "en", langs: ["en-US"] },
    { type: "done", reason: "silence", results: [] },
  );
  assert.deepEqual(finalResult(state), { reason: "empty", text: "", lang: null });
});

test("selected language mode breaks ties", () => {
  const stateZh = apply(
    createInitialState("zh"),
    { type: "ready", mode: "zh", langs: ["zh-CN", "en-US"] },
    { type: "result", lang: "zh-CN", text: "中文", confidence: 0.6 },
    { type: "result", lang: "en-US", text: "Chinese", confidence: 0.6 },
  );
  assert.equal(stateZh.displayLang, "zh-CN");

  const stateEn = apply(
    createInitialState("en"),
    { type: "ready", mode: "en", langs: ["zh-CN", "en-US"] },
    { type: "result", lang: "zh-CN", text: "中文", confidence: 0.6 },
    { type: "result", lang: "en-US", text: "Chinese", confidence: 0.6 },
  );
  assert.equal(stateEn.displayLang, "en-US");
});
