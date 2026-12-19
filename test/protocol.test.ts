import test from "node:test";
import assert from "node:assert/strict";

import { createLineParser, parseHelperEvent, type HelperEvent } from "../src/protocol.ts";

test("parseHelperEvent parses typed events", () => {
  assert.deepEqual(parseHelperEvent('{"type":"preparing"}'), { type: "preparing" });
  assert.deepEqual(parseHelperEvent('{"type":"ready","mode":"auto","langs":["zh-CN","en-US"]}'), {
    type: "ready",
    mode: "auto",
    langs: ["zh-CN", "en-US"],
  });
  assert.deepEqual(parseHelperEvent('{"type":"result","lang":"zh-CN","text":"你好","confidence":0.9}'), {
    type: "result",
    lang: "zh-CN",
    text: "你好",
    confidence: 0.9,
  });
  assert.deepEqual(parseHelperEvent('{"type":"level","db":-42.5}'), { type: "level", db: -42.5 });
  assert.deepEqual(parseHelperEvent('{"type":"level","db":-42,"threshold":-54}'), {
    type: "level",
    db: -42,
    threshold: -54,
  });
  assert.deepEqual(parseHelperEvent('{"type":"vad","floor":-71,"threshold":-54}'), {
    type: "vad",
    floor: -71,
    threshold: -54,
  });
  assert.deepEqual(
    parseHelperEvent(
      '{"type":"done","reason":"silence","results":[{"lang":"zh-CN","text":"你好","confidence":0.9},"bad"]}',
    ),
    {
      type: "done",
      reason: "silence",
      results: [{ lang: "zh-CN", text: "你好", confidence: 0.9 }],
    },
  );
  assert.deepEqual(parseHelperEvent('{"type":"error","code":"mic-denied","message":"nope"}'), {
    type: "error",
    code: "mic-denied",
    message: "nope",
  });
});

test("parseHelperEvent tolerates blank, malformed, and unknown lines", () => {
  assert.equal(parseHelperEvent("   "), null);
  assert.deepEqual(parseHelperEvent("not json"), { type: "unknown", raw: "not json" });
  assert.deepEqual(parseHelperEvent('{"type":"future-event","x":1}'), {
    type: "unknown",
    raw: '{"type":"future-event","x":1}',
  });
  assert.deepEqual(parseHelperEvent("[1,2,3]"), { type: "unknown", raw: "[1,2,3]" });
});

test("createLineParser reassembles lines split across chunks", () => {
  const events: HelperEvent[] = [];
  const parser = createLineParser((event) => events.push(event));

  parser.push('{"type":"prep');
  parser.push('aring"}\n{"type":"le');
  parser.push('vel","db":-30}\n');

  assert.deepEqual(events, [
    { type: "preparing" },
    { type: "level", db: -30 },
  ]);

  // A trailing partial line at EOF is surfaced as unknown instead of dropped.
  parser.push('{"type":"lev');
  parser.flush();
  assert.deepEqual(events.at(-1), { type: "unknown", raw: '{"type":"lev' });
});

test("createLineParser handles multiple lines and CRLF in one chunk", () => {
  const events: HelperEvent[] = [];
  const parser = createLineParser((event) => events.push(event));

  parser.push('{"type":"speech","detected":true}\r\n{"type":"speech","detected":false}\n');

  assert.deepEqual(events, [
    { type: "speech", detected: true },
    { type: "speech", detected: false },
  ]);
});

test("createLineParser emits unknown for non-JSON stdout noise", () => {
  const events: HelperEvent[] = [];
  const parser = createLineParser((event) => events.push(event));

  parser.push("some warning\n");
  parser.push('{"type":"preparing"}\n');

  assert.deepEqual(events, [
    { type: "unknown", raw: "some warning" },
    { type: "preparing" },
  ]);
});
