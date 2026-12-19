// pi-mac-voice native helper
//
// Captures the microphone with AVAudioEngine and transcribes on-device with
// Apple's SpeechAnalyzer / SpeechTranscriber (macOS 26+). No third-party
// libraries, no network at runtime (the speech models are downloaded once by
// the system AssetInventory).
//
// Protocol: newline-delimited JSON on stdout.
//   {"type":"preparing"}
//   {"type":"permission","status":"authorized"}
//   {"type":"assets","lang":"zh-CN","status":"checking"|"downloading"|"installed"}
//   {"type":"download-progress","lang":"zh-CN","value":0.42}
//   {"type":"ready","mode":"auto","langs":["zh-CN","en-US"]}
//   {"type":"level","db":-42.1}
//   {"type":"speech","detected":true}
//   {"type":"result","lang":"zh-CN","text":"...","confidence":0.82}
//   {"type":"done","reason":"silence"|"max"|"nospeech"|"signal"|"cancel",
//              "results":[{"lang":"zh-CN","text":"...","confidence":0.82}]}
//   {"type":"setup","ok":true,"langs":["zh-CN","en-US"]}
//   {"type":"error","code":"...","message":"..."}
//
// Exit code 0 on a normal `done`/`setup`, 1 on `error`.

import AVFoundation
import Accelerate
import Foundation
import Speech

// MARK: - Errors

struct HelperError: Error {
    let code: String
    let message: String

    init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }
}

// MARK: - Output

final class Emitter: @unchecked Sendable {
    private let lock = NSLock()

    func emit(_ object: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: []),
              let line = String(data: data, encoding: .utf8) else { return }
        let payload = Data((line + "\n").utf8)
        lock.lock()
        defer { lock.unlock() }
        FileHandle.standardOutput.write(payload)
    }
}

// MARK: - Signals

final class SignalBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stop = false
    private var cancel = false

    func requestStop() {
        lock.lock()
        stop = true
        lock.unlock()
    }

    func requestCancel() {
        lock.lock()
        cancel = true
        lock.unlock()
    }

    var isStop: Bool {
        lock.lock()
        defer { lock.unlock() }
        return stop
    }

    var isCancel: Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancel
    }
}

func installSignalHandlers(_ box: SignalBox) {
    let sources: [(Int32, @Sendable () -> Void)] = [
        (SIGTERM, { box.requestStop() }),
        (SIGINT, { box.requestCancel() }),
    ]
    for (sig, action) in sources {
        signal(sig, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: sig, queue: DispatchQueue.global())
        source.setEventHandler(handler: action)
        source.resume()
        // Keep the source alive for the lifetime of the process.
        signalSources.append(source)
    }
}

nonisolated(unsafe) var signalSources: [DispatchSourceSignal] = []

// MARK: - Options

struct Options {
    var mode: String = "auto"
    var maxSeconds: Double = 60
    var silenceMs: Double = 2000
    var noSpeechMs: Double = 12000
    var minSpeechMs: Double = 250
    var setupOnly: Bool = false

    static func parse(_ args: [String]) throws -> Options {
        var options = Options()
        var index = 1
        while index < args.count {
            let arg = args[index]

            func nextValue() throws -> String {
                index += 1
                guard index < args.count else {
                    throw HelperError("bad-args", "missing value for \(arg)")
                }
                return args[index]
            }

            switch arg {
            case "--mode":
                options.mode = try nextValue()
            case "--max-seconds":
                guard let value = Double(try nextValue()), value > 0 else {
                    throw HelperError("bad-args", "invalid --max-seconds")
                }
                options.maxSeconds = value
            case "--silence-ms":
                guard let value = Double(try nextValue()), value >= 0 else {
                    throw HelperError("bad-args", "invalid --silence-ms")
                }
                options.silenceMs = value
            case "--no-speech-ms":
                guard let value = Double(try nextValue()), value > 0 else {
                    throw HelperError("bad-args", "invalid --no-speech-ms")
                }
                options.noSpeechMs = value
            case "--min-speech-ms":
                guard let value = Double(try nextValue()), value >= 0 else {
                    throw HelperError("bad-args", "invalid --min-speech-ms")
                }
                options.minSpeechMs = value
            case "--setup":
                options.setupOnly = true
            default:
                throw HelperError("bad-args", "unknown argument \(arg)")
            }
            index += 1
        }
        guard ["auto", "zh", "en"].contains(options.mode) else {
            throw HelperError("bad-args", "invalid --mode \(options.mode)")
        }
        return options
    }
}

// MARK: - Transcript state

final class TranscriptState: @unchecked Sendable {
    struct LangState {
        var finalized: String = ""
        var volatile: String = ""
        var finalConfidenceSum: Double = 0
        var finalWeight: Double = 0
        var volatileConfidence: Double = 0.5
    }

    struct Entry {
        let lang: String
        let text: String
        let confidence: Double
    }

    private let lock = NSLock()
    private var order: [String] = []
    private var states: [String: LangState] = [:]

    init(langs: [String]) {
        for lang in langs where states[lang] == nil {
            order.append(lang)
            states[lang] = LangState()
        }
    }

    private static func join(_ head: String, _ tail: String) -> String {
        if head.isEmpty { return tail }
        if tail.isEmpty { return head }
        if head.hasSuffix(" ") || tail.hasPrefix(" ") { return head + tail }
        return head + " " + tail
    }

    private func current(_ state: LangState) -> (text: String, confidence: Double) {
        let volatileWeight = Double(state.volatile.count)
        let totalWeight = state.finalWeight + volatileWeight
        let confidence: Double
        if totalWeight > 0 {
            confidence = (state.finalConfidenceSum + state.volatileConfidence * volatileWeight) / totalWeight
        } else {
            confidence = 0
        }
        return (Self.join(state.finalized, state.volatile), confidence)
    }

    /// Applies a transcriber result and returns the module's full current transcript.
    func update(lang: String, segment: String, confidence: Double, isFinal: Bool) -> (text: String, confidence: Double) {
        lock.lock()
        defer { lock.unlock() }
        var state = states[lang] ?? LangState()
        if isFinal {
            state.finalized = Self.join(state.finalized, segment)
            state.finalWeight += Double(max(segment.count, 1))
            state.finalConfidenceSum += confidence * Double(max(segment.count, 1))
            state.volatile = ""
            state.volatileConfidence = 0.5
        } else {
            state.volatile = segment
            state.volatileConfidence = confidence
        }
        states[lang] = state
        return current(state)
    }

    /// Returns the latest transcript of every language module, in configured order.
    func snapshot() -> [Entry] {
        lock.lock()
        defer { lock.unlock() }
        return order.compactMap { lang in
            guard let state = states[lang] else { return nil }
            let value = current(state)
            return Entry(lang: lang, text: value.text, confidence: value.confidence)
        }
    }
}

// MARK: - Audio level + voice activity

final class AudioState: @unchecked Sendable {
    struct Snapshot {
        let db: Double
        let hasSpeech: Bool
        let lastActivityAt: Date?
        let threshold: Double
        let floor: Double?
    }

    private let lock = NSLock()
    private let minSpeechMs: Double
    private var noiseSamples: [Double] = []
    private var floor: Double?
    private var threshold: Double = -45
    private var loudRunStart: Date?
    private var loudRunBuffers = 0
    private var lastLoudAt: Date?
    private var lastTranscriptAt: Date?
    private var latestDb: Double = -90
    private var hasSpeech = false

    // ~0.4 s of audio at 1024 frames / 48 kHz. Used to calibrate the room noise floor.
    private let calibrationSamples = 18

    init(minSpeechMs: Double) {
        self.minSpeechMs = minSpeechMs
    }

    func record(_ db: Double, now: Date) {
        lock.lock()
        defer { lock.unlock() }
        latestDb = db

        if floor == nil {
            noiseSamples.append(db)
            if noiseSamples.count >= calibrationSamples {
                let sorted = noiseSamples.sorted()
                // Use a low percentile so a short cough or keyboard clack does not
                // push the speech threshold above a quiet speaker.
                let index = max(0, Int(Double(sorted.count - 1) * 0.2))
                let measured = sorted[index]
                floor = measured
                threshold = min(max(measured + 8, -54), -38)
            }
            return
        }

        if db > threshold {
            loudRunBuffers += 1
            if loudRunStart == nil { loudRunStart = now }
            // Require at least two buffers to ignore single-sample clicks and pops.
            if loudRunBuffers >= 2 {
                lastLoudAt = now
                if !hasSpeech, let start = loudRunStart, now.timeIntervalSince(start) * 1000 >= minSpeechMs {
                    hasSpeech = true
                }
            }
        } else {
            loudRunBuffers = 0
            loudRunStart = nil
        }
    }

    /// Streaming (volatile) transcript text proves speech even when the level
    /// stayed below the loudness threshold (quiet speaker, distant microphone).
    func markTranscriptActivity(_ now: Date) {
        lock.lock()
        defer { lock.unlock() }
        lastTranscriptAt = now
        if !hasSpeech { hasSpeech = true }
    }

    func snapshot() -> Snapshot {
        lock.lock()
        defer { lock.unlock() }
        let activity: Date?
        switch (lastLoudAt, lastTranscriptAt) {
        case let (loud?, transcript?): activity = max(loud, transcript)
        case let (loud?, nil): activity = loud
        case let (nil, transcript?): activity = transcript
        case (nil, nil): activity = nil
        }
        return Snapshot(db: latestDb, hasSpeech: hasSpeech, lastActivityAt: activity, threshold: threshold, floor: floor)
    }
}

func bufferLevelDb(_ buffer: AVAudioPCMBuffer) -> Double {
    guard let channels = buffer.floatChannelData, buffer.frameLength > 0 else { return -90 }
    let count = vDSP_Length(buffer.frameLength)
    var sumOfSquares: Float = 0
    // Built-in microphone input is mono; mix down if more channels show up.
    for channel in 0..<Int(buffer.format.channelCount) {
        var channelSum: Float = 0
        vDSP_svesq(channels[channel], 1, &channelSum, count)
        sumOfSquares += channelSum
    }
    let channelCount = Double(max(Int(buffer.format.channelCount), 1))
    let totalSamples = Double(count) * channelCount
    let mean = Double(sumOfSquares) / totalSamples
    let rms = sqrt(max(mean, 0))
    let db = 20 * log10(max(rms, 1e-7))
    return min(max(db, -90), 0)
}

// MARK: - Speech helpers

func meanConfidence(_ text: AttributedString) -> Double {
    var sum = 0.0
    var weight = 0.0
    for run in text.runs {
        let length = text[run.range].characters.count
        if length == 0 { continue }
        let confidence: Double = run[AttributeScopes.SpeechAttributes.ConfidenceAttribute.self] ?? 0.5
        sum += confidence * Double(length)
        weight += Double(length)
    }
    return weight > 0 ? sum / weight : 0.5
}

func resolveLocales(mode: String) async throws -> [(id: String, locale: Locale)] {
    let wanted: [String]
    switch mode {
    case "zh": wanted = ["zh-CN"]
    case "en": wanted = ["en-US"]
    default: wanted = ["zh-CN", "en-US"]
    }

    var resolved: [(id: String, locale: Locale)] = []
    for identifier in wanted {
        let locale = Locale(identifier: identifier)
        if let equivalent = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
            resolved.append((equivalent.identifier(.bcp47), equivalent))
        } else {
            throw HelperError("unsupported-locale", "speech transcription for \(identifier) is not supported on this Mac")
        }
    }
    return resolved
}

func ensureMicrophone(emitter: Emitter) async throws {
    var status = AVCaptureDevice.authorizationStatus(for: .audio)
    if status == .notDetermined {
        _ = await AVCaptureDevice.requestAccess(for: .audio)
        status = AVCaptureDevice.authorizationStatus(for: .audio)
    }
    switch status {
    case .authorized:
        emitter.emit(["type": "permission", "status": "authorized"])
    case .restricted:
        throw HelperError("mic-restricted", "microphone access is restricted on this Mac")
    default:
        throw HelperError("mic-denied", "microphone access was denied")
    }
}

func ensureAssets(locale: Locale, emitter: Emitter) async throws {
    let id = locale.identifier(.bcp47)
    let probe = SpeechTranscriber(locale: locale, preset: .transcription)

    emitter.emit(["type": "assets", "lang": id, "status": "checking"])
    do {
        _ = try await AssetInventory.reserve(locale: locale)
    } catch {
        // Already reserved or reservation limit reached: an existing install can still work.
    }

    var status = await AssetInventory.status(forModules: [probe])
    if status == .installed {
        emitter.emit(["type": "assets", "lang": id, "status": "installed"])
        return
    }
    if status == .unsupported {
        throw HelperError("assets", "speech model for \(id) is not supported on this Mac")
    }

    do {
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [probe]) {
            emitter.emit(["type": "assets", "lang": id, "status": "downloading"])
            let progressTask = Task {
                while !Task.isCancelled {
                    let value = request.progress.fractionCompleted
                    emitter.emit(["type": "download-progress", "lang": id, "value": value])
                    try? await Task.sleep(nanoseconds: 400_000_000)
                }
            }
            defer { progressTask.cancel() }
            try await request.downloadAndInstall()
        }
    } catch {
        throw HelperError("assets", "failed to download the speech model for \(id): \(error.localizedDescription)")
    }

    status = await AssetInventory.status(forModules: [probe])
    if status != .installed {
        throw HelperError("assets", "speech model for \(id) is not installed (status: \(status))")
    }
    emitter.emit(["type": "download-progress", "lang": id, "value": 1.0])
    emitter.emit(["type": "assets", "lang": id, "status": "installed"])
}

// MARK: - Main

enum Runner {
    static func run(options: Options, emitter: Emitter, signals: SignalBox) async throws {
        emitter.emit(["type": "preparing"])

        guard SpeechTranscriber.isAvailable else {
            throw HelperError("unsupported", "SpeechTranscriber is not available on this Mac")
        }

        let locales = try await resolveLocales(mode: options.mode)

        try await ensureMicrophone(emitter: emitter)

        for entry in locales {
            try await ensureAssets(locale: entry.locale, emitter: emitter)
        }

        let langs = locales.map(\.id)
        if options.setupOnly {
            emitter.emit(["type": "setup", "ok": true, "langs": langs])
            return
        }

        var modules: [SpeechTranscriber] = []
        for entry in locales {
            modules.append(
                SpeechTranscriber(
                    locale: entry.locale,
                    transcriptionOptions: [.etiquetteReplacements],
                    reportingOptions: [.volatileResults, .fastResults],
                    attributeOptions: [.transcriptionConfidence]
                )
            )
        }

        let analyzer = SpeechAnalyzer(modules: modules)
        let context = AnalysisContext()
        context.contextualStrings[.general] = [
            "Python", "JavaScript", "TypeScript", "GitHub", "pi", "npm", "HTML", "CSS",
            "SQL", "JSON", "API", "macOS", "Linux", "React", "Node.js", "VS Code",
        ]
        try? await analyzer.setContext(context)
        guard let analyzerFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules) else {
            throw HelperError("audio", "no compatible audio format for the speech model")
        }

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            throw HelperError("audio", "no microphone input device is available")
        }
        guard let converter = AVAudioConverter(from: inputFormat, to: analyzerFormat) else {
            throw HelperError("audio", "could not convert microphone audio for speech analysis")
        }

        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        let transcript = TranscriptState(langs: langs)
        let audio = AudioState(minSpeechMs: options.minSpeechMs)

        var resultTasks: [Task<Void, Never>] = []
        for (index, module) in modules.enumerated() {
            let lang = langs[index]
            let task = Task {
                do {
                    for try await result in module.results {
                        let segment = String(result.text.characters)
                        let confidence = meanConfidence(result.text)
                        let current = transcript.update(
                            lang: lang,
                            segment: segment,
                            confidence: confidence,
                            isFinal: result.isFinal
                        )
                        if !result.isFinal && !current.text.isEmpty {
                            audio.markTranscriptActivity(Date())
                        }
                        emitter.emit([
                            "type": "result",
                            "lang": lang,
                            "text": current.text,
                            "confidence": current.confidence,
                        ])
                    }
                } catch {
                    emitter.emit(["type": "error", "code": "internal", "message": "transcription failed: \(error)"])
                }
            }
            resultTasks.append(task)
        }

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { buffer, _ in
            let now = Date()
            let db = bufferLevelDb(buffer)
            audio.record(db, now: now)

            let ratio = analyzerFormat.sampleRate / inputFormat.sampleRate
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 1024
            guard let converted = AVAudioPCMBuffer(pcmFormat: analyzerFormat, frameCapacity: capacity) else { return }
            var convertError: NSError?
            var consumed = false
            let status = converter.convert(to: converted, error: &convertError) { _, outStatus in
                if consumed {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                consumed = true
                outStatus.pointee = .haveData
                return buffer
            }
            guard status != .error, converted.frameLength > 0 else { return }
            continuation.yield(AnalyzerInput(buffer: converted))
        }

        do {
            engine.prepare()
            try engine.start()
            try await analyzer.start(inputSequence: stream)
        } catch {
            inputNode.removeTap(onBus: 0)
            engine.stop()
            continuation.finish()
            throw HelperError("audio", "could not start audio capture: \(error.localizedDescription)")
        }

        emitter.emit(["type": "ready", "mode": options.mode, "langs": langs])

        let startedAt = Date()
        var reason: String?
        var lastSpeechDetected = false
        var vadReported = false

        while reason == nil {
            try? await Task.sleep(nanoseconds: 100_000_000)
            let snapshot = audio.snapshot()
            emitter.emit(["type": "level", "db": Int(snapshot.db.rounded()), "threshold": Int(snapshot.threshold.rounded())])
            if !vadReported, let floor = snapshot.floor {
                vadReported = true
                emitter.emit([
                    "type": "vad",
                    "floor": Int(floor.rounded()),
                    "threshold": Int(snapshot.threshold.rounded()),
                ])
            }
            if snapshot.hasSpeech != lastSpeechDetected {
                lastSpeechDetected = snapshot.hasSpeech
                emitter.emit(["type": "speech", "detected": snapshot.hasSpeech])
            }

            if signals.isCancel {
                reason = "cancel"
                break
            }
            if signals.isStop {
                reason = "signal"
                break
            }

            let now = Date()
            let elapsed = now.timeIntervalSince(startedAt)
            if snapshot.hasSpeech, let lastActivity = snapshot.lastActivityAt,
               now.timeIntervalSince(lastActivity) * 1000 >= options.silenceMs {
                reason = "silence"
            } else if !snapshot.hasSpeech && elapsed * 1000 >= options.noSpeechMs {
                reason = "nospeech"
            } else if elapsed >= options.maxSeconds {
                reason = snapshot.hasSpeech ? "max" : "nospeech"
            }
        }

        // Stop capture and flush the analyzer.
        inputNode.removeTap(onBus: 0)
        engine.stop()
        continuation.finish()

        let finalReason = reason ?? "signal"
        do {
            if finalReason == "cancel" {
                await analyzer.cancelAndFinishNow()
            } else {
                try await analyzer.finalizeAndFinishThroughEndOfInput()
            }
        } catch {
            emitter.emit(["type": "error", "code": "internal", "message": "finalize failed: \(error)"])
        }

        for task in resultTasks {
            await task.value
        }

        var results: [[String: Any]] = []
        if finalReason != "cancel" && finalReason != "nospeech" {
            for entry in transcript.snapshot() {
                let trimmed = entry.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                let roundedConfidence = Double(Int((entry.confidence * 1000).rounded())) / 1000
                results.append([
                    "lang": entry.lang,
                    "text": entry.text,
                    "confidence": roundedConfidence,
                ])
            }
        }

        emitter.emit(["type": "done", "reason": finalReason, "results": results])
    }
}

@main
struct VoiceSTT {
    static func main() async {
        let emitter = Emitter()
        let signals = SignalBox()
        installSignalHandlers(signals)

        do {
            let options = try Options.parse(CommandLine.arguments)
            try await Runner.run(options: options, emitter: emitter, signals: signals)
        } catch let error as HelperError {
            emitter.emit(["type": "error", "code": error.code, "message": error.message])
            exit(1)
        } catch {
            emitter.emit(["type": "error", "code": "internal", "message": "\(error)"])
            exit(1)
        }
    }
}
