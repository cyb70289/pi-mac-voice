# pi-mac-voice

Kid-friendly voice input for the Pi editor on macOS 26+.
Speaks Chinese and English, transcribes on-device with Apple's SpeechAnalyzer,
and inserts the text into the editor. It never sends on its own.

## Usage

```sh
pi install /path/to/pi-mac-voice
```

- `ctrl+q` (or `/voice`): open the listening screen, speak, pause for ~2 s.
  The transcript is inserted at the cursor; review it and press Enter to send.
- While listening: `Enter` or `ctrl+q` finishes now, `Tab` cycles language
  (自动 Auto → 中文 → English), `Esc` cancels.
- `/voice auto|zh|en` sets the default language.
- `/voice setup` checks microphone permission and speech models; `/voice status`
  shows availability, language, and shortcut.

First use needs microphone permission for the terminal app and a one-time
speech model download (network required). After that it works offline.

## Requirements

- macOS 26 or later (`SpeechAnalyzer` / `SpeechTranscriber`).
- Xcode Command Line Tools (`swiftc` compiles the helper on first use).
- No npm or Swift packages; only system frameworks (AVFoundation, Speech).
- Microphone TCC permission is attributed to the terminal app running Pi.

## Configuration

- Shortcut: `ctrl+q` by default. Override with `PI_VOICE_KEY` or `"shortcut"`
  in `~/.pi/agent/pi-mac-voice.json` (must be a Ctrl combination that the
  terminal, tmux, and Pi leave free; `ctrl+space` conflicts with macOS input
  switching and `alt+*` keys do not reach Pi when Option sends normal keys).
- Language: `"language": "auto" | "zh" | "en"` in the same file, written by
  `/voice <lang>`. In-screen `Tab` changes the mode for the current session
  only.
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
src/config.ts       language/shortcut config in ~/.pi/agent
```

The helper writes newline-delimited JSON (`preparing`, `assets`, `level`, `vad`,
`speech`, `result`, `done`, `error`) to stdout. The extension compiles the Swift
source once (SHA-256 keyed) into `~/.cache/pi-mac-voice/` and spawns one helper
per voice session.

Behavior worth knowing:

- The listening screen replaces the editor, so stray keystrokes cannot type or
  submit while recording.
- Auto-stop fires ~2 s after the last loud audio or streamed transcript update.
  VAD calibrates the room noise floor; streamed transcript text also arms the
  silence timer, so quiet speech still auto-stops.
- `auto` runs the `zh-CN` and `en-US` models in parallel and picks by
  confidence with script affinity and mode tie-breaks.
- Multiple final segments are joined; Chinese spacing around punctuation and
  between characters is normalized. Text is appended at the cursor (a space is
  added only between Latin words); existing editor text is never replaced.
- `nospeech` and `cancel` results are discarded.
- Audio never leaves the machine; the speech models are Apple system assets
  reserved through `AssetInventory`.

## Tests

```sh
node --test test/*.test.ts
```

Covers transcript normalization/selection/insertion, NDJSON parsing, and the
voice state machine. Live microphone behavior needs a Mac: speak Chinese and
English (including mixed phrases) and inspect the debug log for VAD levels and
confidence values.
