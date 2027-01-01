# pi-mac-voice

Voice input for the Pi editor on macOS 26+, built only on Apple's native
on-device speech stack: `SpeechAnalyzer` / `SpeechTranscriber` for recognition
and `AVAudioEngine` for capture. No external libraries, no npm or Swift
packages — just macOS system frameworks and a small Swift helper compiled with
the Xcode Command Line Tools.

Chinese and English are both recognized automatically from the same utterance;
mixed sentences ("帮我写一个 Python 程序") work too. Recognition runs completely
on-device: voice is never sent to a server, and no network is used after the
one-time speech model download.

## Usage

```sh
pi install https://github.com/cyb70289/pi-mac-voice
```

- `ctrl+q` (or `/voice`): open the listening screen and speak. Pause for ~2 s
  and the recognized text is inserted at the cursor. Review it and press Enter
  to send; nothing is sent automatically.
- While listening: `Enter` or `ctrl+q` finishes now, `Esc` cancels.
- `/voice setup` checks microphone permission and speech models.
- `/voice status` shows availability and the active shortcut.

First use needs microphone permission for the terminal app and a one-time
download of Apple's speech models (network required). After that it works
fully offline.

## Requirements

- macOS 26 or later (`SpeechAnalyzer` / `SpeechTranscriber`).
- Xcode Command Line Tools (`swiftc`).
- Microphone TCC permission is attributed to the terminal app running Pi.

## Configuration

- Shortcut: `ctrl+q` by default. Override with `PI_VOICE_KEY` or `"shortcut"`
  in `~/.pi/agent/pi-mac-voice.json`. Use a Ctrl combination that the terminal,
  tmux, and Pi leave free (`ctrl+space` conflicts with macOS input switching;
  `alt+*` keys do not reach Pi when Option sends normal keys).
- Debug log of the last session: `~/.cache/pi-mac-voice/last-session.log`
  (levels, VAD threshold, per-language results).

## Architecture

```
native/stt.swift    mic capture, VAD, SpeechAnalyzer/SpeechTranscriber, NDJSON events
src/index.ts        extension entry: shortcut, /voice, setup, editor insertion
src/voice-ui.ts     listening screen component, helper lifecycle, debug log
src/voice-state.ts  pure event -> view-state reducer and final result selection
src/protocol.ts     NDJSON event types and incremental line parser
src/transcript.ts   normalization, language selection, editor insertion helpers
src/helper.ts       swiftc build cache, spawn wrapper, setup runner
src/config.ts       optional shortcut override in ~/.pi/agent
```

The helper writes newline-delimited JSON (`preparing`, `assets`, `level`, `vad`,
`speech`, `result`, `done`, `error`) to stdout. The extension compiles the Swift
source once (SHA-256 keyed) into `~/.cache/pi-mac-voice/` and spawns one helper
per voice session.

Behavior worth knowing:

- The listening screen is shown as a focused overlay, so stray keystrokes
  cannot type or submit while recording, and the editor keeps its text and
  cursor position.
- Auto-stop fires ~2 s after the last loud audio or streamed transcript update.
  VAD calibrates the room noise floor; streamed transcript text also arms the
  silence timer, so quiet speech still auto-stops.
- The `zh-CN` and `en-US` models run in parallel on the same audio; the result
  with the better confidence wins (script affinity breaks ties). Apple's
  `SpeechTranscriber` is single-locale and has no built-in language detector, so
  this is the supported way to handle two languages; the Chinese model also
  picks up embedded English words, but it is not a full code-switching model.
- Multiple final segments are joined; Chinese spacing around punctuation and
  between characters is normalized. Text is inserted at the cursor (a space is
  added only between Latin words); existing editor text is never replaced.
- `nospeech` and `cancel` results are discarded.
- Speech models are Apple system assets reserved through `AssetInventory`.
- Audio is processed from memory buffers: no temporary audio files are written.
  The only disk artifacts are the compiled helper (~0.2 MB, stale builds are
  pruned) and a size-capped debug log. When idle (no `ctrl+q` / `/voice`), no
  helper process, microphone capture, or timers run.

## Tests

```sh
node --test test/*.test.ts
```

Covers transcript normalization/selection/insertion, NDJSON parsing, and the
voice state machine. Live microphone behavior needs a Mac: speak Chinese and
English (including mixed phrases) and inspect the debug log for VAD levels and
confidence values.
