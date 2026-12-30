#if os(iOS)
import AVFoundation
import Foundation
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import Observation
import Speech
import SwiftUI
import UIKit

/// Owns the CoreAudio tap and AVAudioEngine off the MainActor so the realtime audio
/// callback never triggers Swift 6 MainActor queue assertions (used in optional iOS system dictation mode).
private final class VoiceAudioTapBridge: @unchecked Sendable {
    private let lock = NSLock()
    private var engine: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var tapInstalled = false
    private var ownsAudioSession = false
    private var lastMeterSentUptime: TimeInterval = 0

    func start(
        request: SFSpeechAudioBufferRecognitionRequest,
        onLevel: @escaping @Sendable (Float) -> Void
    ) throws {
        stop()

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
            .playAndRecord,
            mode: .default,
            options: [.duckOthers, .defaultToSpeaker, .allowBluetooth]
        )
        try session.setActive(true, options: .notifyOthersOnDeactivation)

        lock.lock()
        ownsAudioSession = true
        lock.unlock()

        var started = false
        defer {
            if !started {
                stop()
            }
        }

        let audioEngine = AVAudioEngine()
        let inputNode = audioEngine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw NSError(
                domain: "HubVoiceInput",
                code: -10,
                userInfo: [NSLocalizedDescriptionKey: "当前设备未检测到可用麦克风输入流"]
            )
        }

        lock.lock()
        self.engine = audioEngine
        self.request = request
        self.lastMeterSentUptime = 0
        lock.unlock()

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let self else { return }
            let activeRequest: SFSpeechAudioBufferRecognitionRequest?
            var shouldReportMeter = false
            let now = ProcessInfo.processInfo.systemUptime

            self.lock.lock()
            activeRequest = self.request
            if now - self.lastMeterSentUptime >= 0.08 {
                self.lastMeterSentUptime = now
                shouldReportMeter = true
            }
            self.lock.unlock()

            activeRequest?.append(buffer)

            if shouldReportMeter {
                let rms = Self.computeRMS(buffer: buffer)
                onLevel(HubVoiceAudioMeter.normalizedLevel(rms: rms))
            }
        }

        lock.lock()
        self.tapInstalled = true
        lock.unlock()

        audioEngine.prepare()
        try audioEngine.start()
        started = true
    }

    func stop() {
        lock.lock()
        let activeEngine = engine
        let activeRequest = request
        let hadTap = tapInstalled
        let shouldDeactivate = ownsAudioSession
        engine = nil
        request = nil
        tapInstalled = false
        ownsAudioSession = false
        lock.unlock()

        if let activeEngine {
            if hadTap {
                activeEngine.inputNode.removeTap(onBus: 0)
            }
            if activeEngine.isRunning {
                activeEngine.stop()
            }
        }
        activeRequest?.endAudio()

        if shouldDeactivate {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private static func computeRMS(buffer: AVAudioPCMBuffer) -> Float {
        let frameLength = Int(buffer.frameLength)
        guard frameLength > 0, let channelData = buffer.floatChannelData else { return 0 }
        let samples = channelData[0]
        var sumSquares: Float = 0
        let strideStep = max(1, frameLength / 256)
        var count = 0
        var idx = 0
        while idx < frameLength {
            let s = samples[idx]
            sumSquares += s * s
            count += 1
            idx += strideStep
        }
        guard count > 0 else { return 0 }
        return sqrt(sumSquares / Float(count))
    }
}

/// Thread-safe AVAudioRecorder wrapper for high-accuracy Mac Whisper transcription.
/// Captures lossless 16kHz 16-bit mono Linear PCM (.wav) without AAC frame priming or low-bitrate sibilant smearing.
private final class VoiceFileRecorderBridge: @unchecked Sendable {
    private let lock = NSLock()
    private var recorder: AVAudioRecorder?
    private var fileURL: URL?

    func start() throws -> URL {
        _ = stopAndDiscard()

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
            .record,
            mode: .default,
            options: [.allowBluetooth]
        )
        try? session.setPreferredSampleRate(16_000)
        try session.setActive(true, options: .notifyOthersOnDeactivation)

        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("hh-voice-\(UUID().uuidString).wav")
        var started = false
        defer {
            if !started {
                try? FileManager.default.removeItem(at: url)
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
            }
        }
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatLinearPCM),
            AVSampleRateKey: 16_000.0,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsFloatKey: false,
        ]
        let rec = try AVAudioRecorder(url: url, settings: settings)
        rec.isMeteringEnabled = true
        guard rec.prepareToRecord(), rec.record() else {
            throw NSError(
                domain: "HubVoiceInput",
                code: -11,
                userInfo: [NSLocalizedDescriptionKey: "无法启动麦克风录音"]
            )
        }

        lock.lock()
        recorder = rec
        fileURL = url
        lock.unlock()
        started = true
        return url
    }

    func sampleNormalizedLevel() -> Float {
        lock.lock()
        let rec = recorder
        lock.unlock()
        guard let rec, rec.isRecording else { return 0 }
        rec.updateMeters()
        return HubVoiceAudioMeter.normalizedDecibels(rec.averagePower(forChannel: 0))
    }

    func stopAndReadData() -> Data? {
        lock.lock()
        let rec = recorder
        let url = fileURL
        recorder = nil
        fileURL = nil
        lock.unlock()

        if let rec, rec.isRecording {
            rec.stop()
        }
        if rec != nil {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }

        guard let url else { return nil }
        defer { try? FileManager.default.removeItem(at: url) }
        return try? Data(contentsOf: url)
    }

    @discardableResult
    func stopAndDiscard() -> Bool {
        lock.lock()
        let rec = recorder
        let url = fileURL
        recorder = nil
        fileURL = nil
        lock.unlock()

        let wasRecording = rec?.isRecording ?? false
        if let rec, rec.isRecording {
            rec.stop()
        }
        if let url {
            try? FileManager.default.removeItem(at: url)
        }
        if rec != nil {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        return wasRecording
    }
}

/// Thread-safe teardown box so nonisolated `deinit` on a `@MainActor` controller can
/// safely cancel recognition tasks and remove NotificationCenter observers under Swift 6.
private final class VoiceCleanupBox: @unchecked Sendable {
    private let lock = NSLock()
    private var recognitionTask: SFSpeechRecognitionTask?
    private var observers: [NSObjectProtocol] = []

    func setRecognitionTask(_ task: SFSpeechRecognitionTask?) {
        lock.lock()
        recognitionTask = task
        lock.unlock()
    }

    func finishOrCancelRecognitionTask(cancel: Bool) {
        lock.lock()
        let task = recognitionTask
        recognitionTask = nil
        lock.unlock()
        if cancel {
            task?.cancel()
        } else {
            task?.finish()
        }
    }

    func setObservers(_ list: [NSObjectProtocol]) {
        lock.lock()
        let old = observers
        observers = list
        lock.unlock()
        for observer in old {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    func clearObservers() {
        setObservers([])
    }

    func teardownAll() {
        finishOrCancelRecognitionTask(cancel: true)
        clearObservers()
    }
}

/// Isolated Observable controller (using ObservationRegistrar directly, avoiding Swift macro
/// plugin version mismatches across standalone iOS SDKs) so live audio levels and partial
/// dictation updates only invalidate the local voice bar / button and never rebuild transcripts.
@MainActor
public final class HubVoiceInputController: Observable {
    public typealias TranscribeHandler = @MainActor (Data, String, String) async throws -> HubVoiceTranscribeResponse

    private let observation = ObservationRegistrar()

    private var _state: HubVoiceInputState = .idle
    private var _audioLevel: Float = 0
    private var _elapsedSeconds: Int = 0
    private var _locale: HubVoiceLocale
    private var _engineMode: HubVoiceEngineMode
    private var _permissionAlertTitle: String?
    private var _permissionAlertMessage: String?
    private var _permissionCanOpenSettings: Bool = false

    public var state: HubVoiceInputState {
        get {
            observation.access(self, keyPath: \.state)
            return _state
        }
        set {
            guard _state != newValue else { return }
            observation.withMutation(of: self, keyPath: \.state) { _state = newValue }
        }
    }

    public var audioLevel: Float {
        get {
            observation.access(self, keyPath: \.audioLevel)
            return _audioLevel
        }
        set {
            guard _audioLevel != newValue else { return }
            observation.withMutation(of: self, keyPath: \.audioLevel) { _audioLevel = newValue }
        }
    }

    public var elapsedSeconds: Int {
        get {
            observation.access(self, keyPath: \.elapsedSeconds)
            return _elapsedSeconds
        }
        set {
            guard _elapsedSeconds != newValue else { return }
            observation.withMutation(of: self, keyPath: \.elapsedSeconds) { _elapsedSeconds = newValue }
        }
    }

    public var locale: HubVoiceLocale {
        get {
            observation.access(self, keyPath: \.locale)
            return _locale
        }
        set {
            guard _locale != newValue else { return }
            observation.withMutation(of: self, keyPath: \.locale) { _locale = newValue }
        }
    }

    public var engineMode: HubVoiceEngineMode {
        get {
            observation.access(self, keyPath: \.engineMode)
            return _engineMode
        }
        set {
            guard _engineMode != newValue else { return }
            observation.withMutation(of: self, keyPath: \.engineMode) { _engineMode = newValue }
        }
    }

    public var permissionAlertTitle: String? {
        get {
            observation.access(self, keyPath: \.permissionAlertTitle)
            return _permissionAlertTitle
        }
        set {
            guard _permissionAlertTitle != newValue else { return }
            observation.withMutation(of: self, keyPath: \.permissionAlertTitle) { _permissionAlertTitle = newValue }
        }
    }

    public var permissionAlertMessage: String? {
        get {
            observation.access(self, keyPath: \.permissionAlertMessage)
            return _permissionAlertMessage
        }
        set {
            guard _permissionAlertMessage != newValue else { return }
            observation.withMutation(of: self, keyPath: \.permissionAlertMessage) { _permissionAlertMessage = newValue }
        }
    }

    public var permissionCanOpenSettings: Bool {
        get {
            observation.access(self, keyPath: \.permissionCanOpenSettings)
            return _permissionCanOpenSettings
        }
        set {
            guard _permissionCanOpenSettings != newValue else { return }
            observation.withMutation(of: self, keyPath: \.permissionCanOpenSettings) { _permissionCanOpenSettings = newValue }
        }
    }

    private var draftComposer = HubVoiceDraftComposer()
    private let audioBridge = VoiceAudioTapBridge()
    private let fileRecorder = VoiceFileRecorderBridge()
    private let cleanupBox = VoiceCleanupBox()
    private var speechRecognizer: SFSpeechRecognizer?
    private var activeSessionMode: HubVoiceEngineMode = .whisper
    private var sessionToken = UUID()
    private var elapsedTask: Task<Void, Never>?
    private var meterTask: Task<Void, Never>?
    private var transcribeTask: Task<Void, Never>?
    private var onTextUpdate: ((String) -> Void)?
    private var onCommitComplete: ((String) -> Void)?
    private var onNotify: ((String, Bool) -> Void)?
    private var transcribeHandler: TranscribeHandler?

    public init() {
        let savedLocale = UserDefaults.standard.string(forKey: HubVoiceLocale.storageKey)
        self._locale = savedLocale.flatMap(HubVoiceLocale.init(rawValue:)) ?? .auto
        let savedEngine = UserDefaults.standard.string(forKey: HubVoiceEngineMode.storageKey)
        self._engineMode = savedEngine.flatMap(HubVoiceEngineMode.init(rawValue:)) ?? .whisper
    }

    deinit {
        audioBridge.stop()
        fileRecorder.stopAndDiscard()
        cleanupBox.teardownAll()
        elapsedTask?.cancel()
        meterTask?.cancel()
        transcribeTask?.cancel()
    }

    public var isRecording: Bool {
        state.isRecording
    }

    public var isTranscribing: Bool {
        state.isTranscribing
    }

    public var isActive: Bool {
        state.isActive
    }

    public var formattedElapsed: String {
        let mins = elapsedSeconds / 60
        let secs = elapsedSeconds % 60
        return String(format: "%02d:%02d", mins, secs)
    }

    public var hasPermissionAlert: Bool {
        permissionAlertTitle != nil
    }

    public func dismissPermissionAlert() {
        permissionAlertTitle = nil
        permissionAlertMessage = nil
        permissionCanOpenSettings = false
    }

    public func setEngineMode(_ nextMode: HubVoiceEngineMode) {
        guard engineMode != nextMode else { return }
        engineMode = nextMode
        UserDefaults.standard.set(nextMode.rawValue, forKey: HubVoiceEngineMode.storageKey)
        if state == .listening {
            let base = draftComposer.composedText
            let updateHandler = onTextUpdate
            let commitHandler = onCommitComplete
            let notifyHandler = onNotify
            let trans = transcribeHandler
            stopInternal(restoreOriginal: false)
            if let updateHandler {
                Task {
                    await start(
                        currentText: base,
                        transcribe: trans,
                        onTextUpdate: updateHandler,
                        onCommitComplete: commitHandler,
                        onNotify: notifyHandler
                    )
                }
            }
        }
    }

    public func setLocale(_ nextLocale: HubVoiceLocale, restartIfRecording: Bool = true) {
        guard locale != nextLocale else { return }
        locale = nextLocale
        UserDefaults.standard.set(nextLocale.rawValue, forKey: HubVoiceLocale.storageKey)
        if restartIfRecording && state == .listening && activeSessionMode == .system {
            let latestText = draftComposer.finish()
            let updateHandler = onTextUpdate
            let commitHandler = onCommitComplete
            let notifyHandler = onNotify
            let trans = transcribeHandler
            stopInternal(restoreOriginal: false)
            updateHandler?(latestText)
            if let updateHandler {
                Task {
                    await start(
                        currentText: latestText,
                        transcribe: trans,
                        onTextUpdate: updateHandler,
                        onCommitComplete: commitHandler,
                        onNotify: notifyHandler
                    )
                }
            }
        }
    }

    public func toggle(
        currentText: String,
        transcribe: TranscribeHandler? = nil,
        onTextUpdate: @escaping (String) -> Void,
        onCommitComplete: ((String) -> Void)? = nil,
        onNotify: ((String, Bool) -> Void)? = nil
    ) {
        if state == .transcribing {
            return
        }
        if state.isActive {
            finishAndCommit()
        } else {
            Task {
                await start(
                    currentText: currentText,
                    transcribe: transcribe,
                    onTextUpdate: onTextUpdate,
                    onCommitComplete: onCommitComplete,
                    onNotify: onNotify
                )
            }
        }
    }

    public func start(
        currentText: String,
        transcribe: TranscribeHandler? = nil,
        onTextUpdate: @escaping (String) -> Void,
        onCommitComplete: ((String) -> Void)? = nil,
        onNotify: ((String, Bool) -> Void)? = nil
    ) async {
        guard !state.isActive else { return }
        dismissPermissionAlert()
        self.onTextUpdate = onTextUpdate
        self.onCommitComplete = onCommitComplete
        self.onNotify = onNotify
        self.transcribeHandler = transcribe

        let desiredMode: HubVoiceEngineMode = (engineMode == .whisper && transcribe != nil) ? .whisper : .system
        activeSessionMode = desiredMode
        state = .requestingPermission

        if desiredMode == .whisper {
            let allowed = await ensureMicrophoneOnlyPermission()
            guard allowed else {
                state = .idle
                return
            }
            startWhisperRecording(currentText: currentText)
        } else {
            let allowed = await ensureSystemSpeechPermissions()
            guard allowed else {
                state = .idle
                return
            }
            startSystemDictation(currentText: currentText)
        }
    }

    private func startWhisperRecording(currentText: String) {
        let token = UUID()
        sessionToken = token
        draftComposer.begin(baseText: currentText)
        audioLevel = 0
        elapsedSeconds = 0
        installLifecycleObservers()

        do {
            _ = try fileRecorder.start()
            state = .listening
            startElapsedTimer(token: token, maxSeconds: 180)
            startFileMeterPolling(token: token)
        } catch {
            stopInternal(restoreOriginal: false)
            let msg = "无法启动麦克风录音：\(error.localizedDescription)"
            state = .error(msg)
            onNotify?(msg, true)
        }
    }

    private func startSystemDictation(currentText: String) {
        let resolvedId = locale.resolvedLocaleIdentifier()
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: resolvedId)) ?? SFSpeechRecognizer()
        guard let recognizer else {
            let msg = "当前语言（\(locale.displayName)）暂不支持系统语音识别"
            state = .error(msg)
            onNotify?(msg, true)
            return
        }
        guard recognizer.isAvailable else {
            let msg = "系统语音识别服务暂不可用，请切换到 Whisper 高精度模式"
            state = .error(msg)
            onNotify?(msg, true)
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        request.taskHint = .dictation

        let token = UUID()
        sessionToken = token
        speechRecognizer = recognizer
        draftComposer.begin(baseText: currentText)
        audioLevel = 0
        elapsedSeconds = 0

        installLifecycleObservers()

        let task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let transcript = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let errorCode = (error as NSError?)?.code
            let errorDomain = (error as NSError?)?.domain
            let errorMessage = error?.localizedDescription

            Task { @MainActor [weak self] in
                guard let self, self.sessionToken == token else { return }
                if let transcript {
                    let merged = self.draftComposer.updateTranscript(transcript, isFinal: isFinal)
                    self.onTextUpdate?(merged)
                }
                if isFinal {
                    self.finishSystemDictation()
                    return
                }
                if let errorMessage {
                    if errorDomain == "kAFAssistantErrorDomain" && (errorCode == 216 || errorCode == 203 || errorCode == 1110) {
                        if self.state.isRecording {
                            self.finishSystemDictation()
                        }
                        return
                    }
                    self.handleSystemRecognitionFailure(errorMessage)
                }
            }
        }
        cleanupBox.setRecognitionTask(task)

        do {
            try audioBridge.start(request: request) { [weak self] level in
                Task { @MainActor [weak self] in
                    guard let self, self.sessionToken == token, self.state == .listening else { return }
                    self.audioLevel = HubVoiceAudioMeter.smoothed(current: self.audioLevel, target: level)
                }
            }
            state = .listening
            startElapsedTimer(token: token, maxSeconds: 55)
        } catch {
            stopInternal(restoreOriginal: false)
            let msg = "无法启动麦克风：\(error.localizedDescription)"
            state = .error(msg)
            onNotify?(msg, true)
        }
    }

    @discardableResult
    public func finishAndCommit() -> String {
        guard state.isActive else { return draftComposer.composedText }
        if activeSessionMode == .whisper {
            finishWhisperAndTranscribe()
            return draftComposer.composedText
        }
        return finishSystemDictation()
    }

    private func finishWhisperAndTranscribe() {
        guard state == .listening || state == .requestingPermission else { return }
        let token = sessionToken
        elapsedTask?.cancel()
        elapsedTask = nil
        meterTask?.cancel()
        meterTask = nil
        removeLifecycleObservers()

        let audioData = fileRecorder.stopAndReadData()
        audioLevel = 0

        guard let audioData, audioData.count > 256 else {
            state = .idle
            elapsedSeconds = 0
            onNotify?("录音时间太短，未捕获到语音", false)
            return
        }
        guard let transcribeHandler else {
            state = .idle
            elapsedSeconds = 0
            onNotify?("当前未连接 Mac Whisper 服务，请切换到「系统」听写模式", true)
            return
        }

        let selectedLocale = locale.rawValue
        let updateHandler = onTextUpdate
        let commitHandler = onCommitComplete
        let notifyHandler = onNotify
        state = .transcribing

        transcribeTask?.cancel()
        transcribeTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let result = try await transcribeHandler(audioData, "audio/wav", selectedLocale)
                guard !Task.isCancelled, self.sessionToken == token else { return }
                let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
                self.state = .idle
                self.elapsedSeconds = 0
                if text.isEmpty {
                    notifyHandler?("未识别到清晰语音，请靠近麦克风重试", false)
                    return
                }
                let merged = self.draftComposer.updateTranscript(text, isFinal: true)
                updateHandler?(merged)
                commitHandler?(merged)
            } catch {
                guard !Task.isCancelled, self.sessionToken == token else { return }
                self.state = .error(error.localizedDescription)
                self.elapsedSeconds = 0
                notifyHandler?("Whisper 转写失败：\(error.localizedDescription)", true)
            }
        }
    }

    @discardableResult
    private func finishSystemDictation() -> String {
        let finalText = draftComposer.finish()
        let updateHandler = onTextUpdate
        let commitHandler = onCommitComplete
        stopInternal(restoreOriginal: false)
        updateHandler?(finalText)
        commitHandler?(finalText)
        return finalText
    }

    public func cancelAndRestore() {
        guard state.isActive else { return }
        let restored = draftComposer.cancel()
        let updateHandler = onTextUpdate
        stopInternal(restoreOriginal: true)
        updateHandler?(restored)
    }

    public func stopSilentlyIfNeeded() {
        guard state.isActive else { return }
        if activeSessionMode == .whisper {
            stopInternal(restoreOriginal: false)
        } else {
            _ = finishSystemDictation()
        }
    }

    private func handleSystemRecognitionFailure(_ message: String) {
        let hadSpoken = draftComposer.hasSpokenContent
        let finalText = draftComposer.finish()
        let updateHandler = onTextUpdate
        let commitHandler = onCommitComplete
        let notifyHandler = onNotify
        stopInternal(restoreOriginal: false)
        if hadSpoken {
            updateHandler?(finalText)
            commitHandler?(finalText)
        }
        state = .error(message)
        notifyHandler?("语音识别中断：\(message)", true)
    }

    private func stopInternal(restoreOriginal: Bool) {
        sessionToken = UUID()
        elapsedTask?.cancel()
        elapsedTask = nil
        meterTask?.cancel()
        meterTask = nil
        transcribeTask?.cancel()
        transcribeTask = nil
        removeLifecycleObservers()

        audioBridge.stop()
        fileRecorder.stopAndDiscard()
        cleanupBox.finishOrCancelRecognitionTask(cancel: restoreOriginal)
        speechRecognizer = nil
        audioLevel = 0
        elapsedSeconds = 0
        state = .idle
    }

    private func startFileMeterPolling(token: UUID) {
        meterTask?.cancel()
        meterTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(75))
                guard let self, !Task.isCancelled, self.sessionToken == token, self.state == .listening else {
                    return
                }
                let next = self.fileRecorder.sampleNormalizedLevel()
                self.audioLevel = HubVoiceAudioMeter.smoothed(current: self.audioLevel, target: next)
            }
        }
    }

    private func startElapsedTimer(token: UUID, maxSeconds: Int) {
        elapsedTask?.cancel()
        elapsedTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self, !Task.isCancelled, self.sessionToken == token, self.state == .listening else {
                    return
                }
                self.elapsedSeconds += 1
                if self.elapsedSeconds >= maxSeconds {
                    self.onNotify?("已达到单次录音时长上限，正在自动转写", false)
                    self.finishAndCommit()
                    return
                }
            }
        }
    }

    private func installLifecycleObservers() {
        let interruption = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let typeRaw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            if typeRaw == AVAudioSession.InterruptionType.began.rawValue {
                Task { @MainActor [weak self] in
                    self?.finishAndCommit()
                }
            }
        }
        let resign = NotificationCenter.default.addObserver(
            forName: UIApplication.willResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.stopSilentlyIfNeeded()
            }
        }
        cleanupBox.setObservers([interruption, resign])
    }

    private func removeLifecycleObservers() {
        cleanupBox.clearObservers()
    }

    private func ensureMicrophoneOnlyPermission() async -> Bool {
        var micStatus = Self.mapMicStatus(AVAudioApplication.shared.recordPermission)
        let initial = HubVoicePermissionResolution.evaluateMicrophoneOnly(micStatus)
        switch initial {
        case .ready:
            return true
        case .denied(let title, let message, let openSettings):
            presentPermissionDenied(title: title, message: message, openSettings: openSettings)
            return false
        case .needsRequest:
            let granted = await AVAudioApplication.requestRecordPermission()
            micStatus = granted ? .authorized : .denied
            let after = HubVoicePermissionResolution.evaluateMicrophoneOnly(micStatus)
            if case .ready = after {
                return true
            }
            if case .denied(let title, let message, let openSettings) = after {
                presentPermissionDenied(title: title, message: message, openSettings: openSettings)
            }
            return false
        }
    }

    private func ensureSystemSpeechPermissions() async -> Bool {
        var speechStatus = Self.mapSpeechStatus(SFSpeechRecognizer.authorizationStatus())
        var micStatus = Self.mapMicStatus(AVAudioApplication.shared.recordPermission)

        let initial = HubVoicePermissionResolution.evaluate(speech: speechStatus, microphone: micStatus)
        switch initial {
        case .ready:
            return true
        case .denied(let title, let message, let openSettings):
            presentPermissionDenied(title: title, message: message, openSettings: openSettings)
            return false
        case .needsRequest(let needSpeech, let needMic):
            if needMic {
                let granted = await AVAudioApplication.requestRecordPermission()
                micStatus = granted ? .authorized : .denied
            }
            if needSpeech && micStatus == .authorized {
                let authStatus = await Self.requestSpeechAuthorization()
                speechStatus = Self.mapSpeechStatus(authStatus)
            }
            let after = HubVoicePermissionResolution.evaluate(speech: speechStatus, microphone: micStatus)
            switch after {
            case .ready:
                return true
            case .denied(let title, let message, let openSettings):
                presentPermissionDenied(title: title, message: message, openSettings: openSettings)
                return false
            case .needsRequest:
                presentPermissionDenied(
                    title: "需要开启语音权限",
                    message: "请允许麦克风与语音识别权限后重试。",
                    openSettings: true
                )
                return false
            }
        }
    }

    private func presentPermissionDenied(title: String, message: String, openSettings: Bool) {
        permissionAlertTitle = title
        permissionAlertMessage = message
        permissionCanOpenSettings = openSettings
        onNotify?(message, true)
    }

    private static func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
    }

    private static func mapSpeechStatus(_ status: SFSpeechRecognizerAuthorizationStatus) -> HubVoicePermissionStatus {
        switch status {
        case .authorized: return .authorized
        case .denied: return .denied
        case .restricted: return .restricted
        case .notDetermined: return .notDetermined
        @unknown default: return .denied
        }
    }

    private static func mapMicStatus(_ status: AVAudioApplication.recordPermission) -> HubVoicePermissionStatus {
        switch status {
        case .granted: return .authorized
        case .denied: return .denied
        case .undetermined: return .notDetermined
        @unknown default: return .denied
        }
    }
}

// MARK: - Reusable Native Voice Input UI Components

public struct HubVoiceInputButton: View {
    public enum Style {
        case compactTool
        case circleInput
        case pillLabel
    }

    let controller: HubVoiceInputController
    let style: Style
    let isDisabled: Bool
    let action: () -> Void

    public init(
        controller: HubVoiceInputController,
        style: Style = .compactTool,
        isDisabled: Bool = false,
        action: @escaping () -> Void
    ) {
        self.controller = controller
        self.style = style
        self.isDisabled = isDisabled
        self.action = action
    }

    public var body: some View {
        let recording = controller.isRecording
        let busy = controller.state == .requestingPermission || controller.isTranscribing
        Button(action: action) {
            switch style {
            case .compactTool:
                Group {
                    if busy {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: recording ? "stop.fill" : "mic.fill")
                            .font(.system(size: recording ? 11.5 : 12.5, weight: .semibold))
                            .foregroundStyle(recording ? Color.white : HubTheme.textPrimary)
                    }
                }
                .frame(width: 28, height: 26)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(recording ? HubTheme.danger : HubTheme.surfaceSubtle)
                )

            case .circleInput:
                Group {
                    if busy {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: recording ? "stop.fill" : "mic.fill")
                            .font(.system(size: recording ? 13 : 16, weight: .semibold))
                            .foregroundStyle(recording ? Color.white : HubTheme.textSecondary)
                    }
                }
                .frame(width: 34, height: 34)
                .background(
                    Circle().fill(recording ? HubTheme.danger : HubTheme.surfaceSubtle)
                )

            case .pillLabel:
                HStack(spacing: 4) {
                    if busy {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: recording ? "stop.circle.fill" : "mic.fill")
                            .font(.system(size: 12, weight: .semibold))
                    }
                    Text(controller.isTranscribing ? "识别中…" : (recording ? "完成语音" : "语音"))
                        .font(.system(size: 11.5, weight: .semibold))
                }
                .foregroundStyle(recording ? Color.white : HubTheme.textPrimary)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(Capsule().fill(recording ? HubTheme.danger : HubTheme.surfaceElevated))
            }
        }
        .buttonStyle(.plain)
        .disabled((isDisabled && !controller.isActive) || controller.isTranscribing)
        .accessibilityLabel(recording ? "停止并转写语音" : "开始语音输入")
    }
}

public struct HubVoiceRecordingBar: View {
    let controller: HubVoiceInputController
    let onOpenSettings: (() -> Void)?

    public init(controller: HubVoiceInputController, onOpenSettings: (() -> Void)? = nil) {
        self.controller = controller
        self.onOpenSettings = onOpenSettings
    }

    public var body: some View {
        VStack(spacing: 6) {
            if controller.isActive {
                HStack(spacing: 8) {
                    HStack(spacing: 6) {
                        if controller.isTranscribing {
                            ProgressView()
                                .controlSize(.small)
                                .tint(HubTheme.accent)
                            Text("Whisper 高精度识别中…")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(HubTheme.textPrimary)
                                .lineLimit(1)
                        } else {
                            Circle()
                                .fill(HubTheme.danger)
                                .frame(width: 8, height: 8)

                            VoiceMeterWaveformView(level: controller.audioLevel, active: controller.isRecording)

                            Text(
                                controller.state == .requestingPermission
                                    ? "请求权限…"
                                    : "\(controller.engineMode.shortLabel) \(controller.formattedElapsed)"
                            )
                            .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(HubTheme.textPrimary)
                            .lineLimit(1)
                        }
                    }

                    Spacer(minLength: 4)

                    if !controller.isTranscribing {
                        Menu {
                            Section("识别引擎") {
                                ForEach(HubVoiceEngineMode.allCases) { mode in
                                    Button {
                                        controller.setEngineMode(mode)
                                    } label: {
                                        if controller.engineMode == mode {
                                            Label(mode.displayName, systemImage: "checkmark")
                                        } else {
                                            Text(mode.displayName)
                                        }
                                    }
                                }
                            }
                            Section("语音语言") {
                                ForEach(HubVoiceLocale.allCases) { option in
                                    Button {
                                        controller.setLocale(option)
                                    } label: {
                                        if controller.locale == option {
                                            Label(option.displayName, systemImage: "checkmark")
                                        } else {
                                            Text(option.displayName)
                                        }
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "waveform.badge.mic")
                                    .font(.system(size: 10, weight: .semibold))
                                Text(controller.locale.shortLabel)
                                    .font(.system(size: 11, weight: .semibold))
                            }
                            .foregroundStyle(HubTheme.textSecondary)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3.5)
                            .background(Capsule().fill(HubTheme.surfaceSubtle))
                        }
                    }

                    Button {
                        controller.cancelAndRestore()
                    } label: {
                        Text("取消")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(HubTheme.textSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Capsule().fill(HubTheme.surfaceSubtle))
                    }
                    .buttonStyle(.plain)

                    if !controller.isTranscribing {
                        Button {
                            _ = controller.finishAndCommit()
                        } label: {
                            Text("完成")
                                .font(.system(size: 11.5, weight: .bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .background(Capsule().fill(HubTheme.danger))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill((controller.isTranscribing ? HubTheme.accent : HubTheme.danger).opacity(0.11))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke((controller.isTranscribing ? HubTheme.accent : HubTheme.danger).opacity(0.32), lineWidth: 1)
                        )
                )
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }

            if let title = controller.permissionAlertTitle,
               let message = controller.permissionAlertMessage {
                HStack(spacing: 8) {
                    Image(systemName: "mic.slash.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(HubTheme.warn)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Text(message)
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 4)
                    if controller.permissionCanOpenSettings {
                        Button("去设置") {
                            controller.dismissPermissionAlert()
                            if let onOpenSettings {
                                onOpenSettings()
                            } else if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        }
                        .font(.system(size: 11.5, weight: .bold))
                        .foregroundStyle(HubTheme.accent)
                        .buttonStyle(.plain)
                    }
                    Button {
                        controller.dismissPermissionAlert()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .fill(HubTheme.warn.opacity(0.12))
                        .overlay(
                            RoundedRectangle(cornerRadius: 11, style: .continuous)
                                .stroke(HubTheme.warn.opacity(0.32), lineWidth: 1)
                        )
                )
            }
        }
    }
}

private struct VoiceMeterWaveformView: View {
    let level: Float
    let active: Bool

    var body: some View {
        let heights = HubVoiceAudioMeter.barHeights(level: active ? level : 0, barCount: 5)
        HStack(spacing: 2.5) {
            ForEach(Array(heights.enumerated()), id: \.offset) { _, h in
                Capsule()
                    .fill(HubTheme.danger)
                    .frame(width: 2.5, height: max(4, CGFloat(h) * 16))
            }
        }
        .frame(height: 16)
        .animation(.easeOut(duration: 0.08), value: level)
    }
}
#endif
