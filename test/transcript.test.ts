import test from "node:test";
import assert from "node:assert/strict";

import {
  insertPrefixFor,
  insertSpacingFor,
  insertTranscript,
  normalizeTranscript,
  selectBestResult,
} from "../src/transcript.ts";

test("normalizeTranscript removes spaces around Chinese punctuation", () => {
  assert.equal(normalizeTranscript("什么 ？"), "什么？");
  assert.equal(normalizeTranscript("你好 ， 今天 天气 真好 ！"), "你好，今天天气真好！");
});

test("normalizeTranscript removes spaces between Chinese characters", () => {
  assert.equal(normalizeTranscript("今 天 天 气 真 好"), "今天天气真好");
});

test("normalizeTranscript keeps spaces between Latin words and mixed text", () => {
  assert.equal(normalizeTranscript("Hello   world, how are you?"), "Hello world, how are you?");
  assert.equal(normalizeTranscript("帮我把 Hello world 改成 中文"), "帮我把 Hello world 改成中文");
  assert.equal(normalizeTranscript("   "), "");
});

test("selectBestResult picks the only non-empty candidate", () => {
  const best = selectBestResult([
    { lang: "zh-CN", text: "   ", confidence: 0.9 },
    { lang: "en-US", text: "Hello world", confidence: 0.4 },
  ]);
  assert.deepEqual(best, { text: "Hello world", lang: "en-US", confidence: 0.4 });
});

test("selectBestResult prefers higher confidence", () => {
  const best = selectBestResult([
    { lang: "zh-CN", text: "哈喽 看 尤", confidence: 0.35 },
    { lang: "en-US", text: "Hello, can you", confidence: 0.85 },
  ]);
  assert.equal(best?.text, "Hello, can you");
  assert.equal(best?.lang, "en-US");
});

test("selectBestResult favors Chinese text from the Chinese module on ties", () => {
  const best = selectBestResult([
    { lang: "zh-CN", text: "今天天气真好", confidence: 0.5 },
    { lang: "en-US", text: "jin tian tian qi", confidence: 0.5 },
  ]);
  assert.equal(best?.lang, "zh-CN");
  assert.equal(best?.text, "今天天气真好");
});

test("selectBestResult normalizes the chosen text", () => {
  const best = selectBestResult([{ lang: "zh-CN", text: "今天 天气 真好 ？", confidence: 0.9 }]);
  assert.equal(best?.text, "今天天气真好？");
});

test("insertTranscript appends and never destroys existing text", () => {
  assert.equal(insertTranscript("", "你好"), "你好");
  assert.equal(insertTranscript("你好", "世界"), "你好世界");
  assert.equal(insertTranscript("hello ", "world"), "hello world");
  assert.equal(insertTranscript("hello", "world"), "hello world");
  assert.equal(insertTranscript("写个", "Python 程序"), "写个Python 程序");
  assert.equal(insertTranscript("keep me", "   "), "keep me");
});

test("insertPrefixFor only adds a space between Latin words", () => {
  assert.equal(insertPrefixFor("", "hello"), "");
  assert.equal(insertPrefixFor("hello ", "world"), "");
  assert.equal(insertPrefixFor("hello", "world"), " ");
  assert.equal(insertPrefixFor("hello", "你好"), "");
  assert.equal(insertPrefixFor("你好", "hello"), "");
  assert.equal(insertPrefixFor("你好", "世界"), "");
});

test("insertSpacingFor spaces Latin words on both sides of the cursor", () => {
  assert.deepEqual(insertSpacingFor("hello", "", "world"), { prefix: " ", suffix: "" });
  assert.deepEqual(insertSpacingFor("", "world", "hello"), { prefix: "", suffix: " " });
  assert.deepEqual(insertSpacingFor("hello", "world", "there"), { prefix: " ", suffix: " " });
  assert.deepEqual(insertSpacingFor("hello ", " world", "there"), { prefix: "", suffix: "" });
  assert.deepEqual(insertSpacingFor("你好", "世界", "hello"), { prefix: "", suffix: "" });
  assert.deepEqual(insertSpacingFor("hello", ".", "world"), { prefix: " ", suffix: "" });
  assert.deepEqual(insertSpacingFor("hello", "world", "   "), { prefix: "", suffix: "" });
});
