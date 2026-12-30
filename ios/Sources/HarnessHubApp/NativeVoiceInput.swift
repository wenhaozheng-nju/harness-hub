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
/// callback never triggers Swift 6 MainActor queue assertions.
private final class VoiceAudioTapBridge: @unchecked Sendable {
    private let lock = NSLock()
    private var engine: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var tapInstalled = false
    private var lastMeterSentUptime: TimeInterval = 0

    func start(
        request: SFSpeechAudioBufferRecognitionRequest,
        onLevel: @escaping @Sendable (Float) -> Void
    ) throws {
        stop()

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
            .playAndRecord,
            mode: .measurement,
            options: [.duckOthers, .defaultToSpeaker, .allowBluetooth]
        )
        try session.setActive(true, options: .notifyOthersOnDeactivation)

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
    }

    func stop() {
        lock.lock()
        let activeEngine = engine
        let activeRequest = request
        let hadTap = tapInstalled
        engine = nil
        request = nil
        tapInstalled = false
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

        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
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
    private let observation = ObservationRegistrar()

    private var _state: HubVoiceInputState = .idle
    private var _audioLevel: Float = 0
    private var _elapsedSeconds: Int = 0
    private var _locale: HubVoiceLocale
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
    private let cleanupBox = VoiceCleanupBox()
    private var speechRecognizer: SFSpeechRecognizer?
    private var sessionToken = UUID()
    private var elapsedTask: Task<Void, Never>?
    private var onTextUpdate: ((String) -> Void)?
    private var onCommitComplete: ((String) -> Void)?
    private var onNotify: ((String, Bool) -> Void)?

    public init() {
        let saved = UserDefaults.standard.string(forKey: HubVoiceLocale.storageKey)
        self._locale = saved.flatMap(HubVoiceLocale.init(rawValue:)) ?? .auto
    }

    deinit {
        audioBridge.stop()
        cleanupBox.teardownAll()
        elapsedTask?.cancel()
    }

    public var isRecording: Bool {
        state.isRecording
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

    public func setLocale(_ nextLocale: HubVoiceLocale, restartIfRecording: Bool = true) {
        guard locale != nextLocale else { return }
        locale = nextLocale
        UserDefaults.standard.set(nextLocale.rawValue, forKey: HubVoiceLocale.storageKey)
        if restartIfRecording && state == .listening {
            let latestText = draftComposer.finish()
            let updateHandler = onTextUpdate
            let commitHandler = onCommitComplete
            let notifyHandler = onNotify
            stopInternal(restoreOriginal: false, invokeCommit: false)
            updateHandler?(latestText)
            if let updateHandler {
                Task {
                    await start(
                        currentText: latestText,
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
        onTextUpdate: @escaping (String) -> Void,
        onCommitComplete: ((String) -> Void)? = nil,
        onNotify: ((String, Bool) -> Void)? = nil
    ) {
        if state.isActive {
            finishAndCommit()
        } else {
            Task {
                await start(
                    currentText: currentText,
                    onTextUpdate: onTextUpdate,
                    onCommitComplete: onCommitComplete,
                    onNotify: onNotify
                )
            }
        }
    }

    public func start(
        currentText: String,
        onTextUpdate: @escaping (String) -> Void,
        onCommitComplete: ((String) -> Void)? = nil,
        onNotify: ((String, Bool) -> Void)? = nil
    ) async {
        guard !state.isActive else { return }
        dismissPermissionAlert()
        self.onTextUpdate = onTextUpdate
        self.onCommitComplete = onCommitComplete
        self.onNotify = onNotify

        state = .requestingPermission

        let allowed = await ensurePermissions()
        guard allowed else {
            state = .idle
            return
        }

        let resolvedId = locale.resolvedLocaleIdentifier()
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: resolvedId)) ?? SFSpeechRecognizer()
        guard let recognizer else {
            let msg = "当前语言（\(locale.displayName)）暂不支持系统语音识别"
            state = .error(msg)
            onNotify?(msg, true)
            return
        }
        guard recognizer.isAvailable else {
            let msg = "系统语音识别服务暂不可用，请检查网络或稍后重试"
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
                    self.finishAndCommit()
                    return
                }
                if let errorMessage {
                    // Ignore benign cancellation codes triggered when the user taps Done / Cancel.
                    if errorDomain == "kAFAssistantErrorDomain" && (errorCode == 216 || errorCode == 203 || errorCode == 1110) {
                        if self.state.isRecording {
                            self.finishAndCommit()
                        }
                        return
                    }
                    self.handleRecognitionFailure(errorMessage)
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
            startElapsedTimer(token: token)
        } catch {
            stopInternal(restoreOriginal: false, invokeCommit: false)
            let msg = "无法启动麦克风：\(error.localizedDescription)"
            state = .error(msg)
            onNotify?(msg, true)
        }
    }

    @discardableResult
    public func finishAndCommit() -> String {
        guard state.isActive else { return draftComposer.composedText }
        let finalText = draftComposer.finish()
        let updateHandler = onTextUpdate
        let commitHandler = onCommitComplete
        stopInternal(restoreOriginal: false, invokeCommit: false)
        updateHandler?(finalText)
        commitHandler?(finalText)
        return finalText
    }

    public func cancelAndRestore() {
        guard state.isActive else { return }
        let restored = draftComposer.cancel()
        let updateHandler = onTextUpdate
        stopInternal(restoreOriginal: true, invokeCommit: false)
        updateHandler?(restored)
    }

    public func stopSilentlyIfNeeded() {
        guard state.isActive else { return }
        _ = finishAndCommit()
    }

    private func handleRecognitionFailure(_ message: String) {
        let hadSpoken = draftComposer.hasSpokenContent
        let finalText = draftComposer.finish()
        let updateHandler = onTextUpdate
        let commitHandler = onCommitComplete
        let notifyHandler = onNotify
        stopInternal(restoreOriginal: false, invokeCommit: false)
        if hadSpoken {
            updateHandler?(finalText)
            commitHandler?(finalText)
        }
        state = .error(message)
        notifyHandler?("语音识别中断：\(message)", true)
    }

    private func stopInternal(restoreOriginal: Bool, invokeCommit: Bool) {
        sessionToken = UUID()
        elapsedTask?.cancel()
        elapsedTask = nil
        removeLifecycleObservers()

        audioBridge.stop()
        cleanupBox.finishOrCancelRecognitionTask(cancel: restoreOriginal)
        speechRecognizer = nil
        audioLevel = 0
        elapsedSeconds = 0
        state = .idle

        if invokeCommit {
            let finalText = draftComposer.finish()
            onTextUpdate?(finalText)
            onCommitComplete?(finalText)
        }
    }

    private func startElapsedTimer(token: UUID) {
        elapsedTask?.cancel()
        elapsedTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self, !Task.isCancelled, self.sessionToken == token, self.state == .listening else {
                    return
                }
                self.elapsedSeconds += 1
                // Apple SFSpeechRecognizer sessions have ~60s limit; commit gracefully at 55s.
                if self.elapsedSeconds >= 55 {
                    self.onNotify?("已达到单次语音识别时长上限，已自动保存转写内容", false)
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
                    self?.stopSilentlyIfNeeded()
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

    private func ensurePermissions() async -> Bool {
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
        let requesting = controller.state == .requestingPermission
        Button(action: action) {
            switch style {
            case .compactTool:
                Group {
                    if requesting {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: recording ? "waveform.circle.fill" : "mic.fill")
                            .font(.system(size: recording ? 14 : 12.5, weight: .semibold))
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
                    if requesting {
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
                    if requesting {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: recording ? "stop.circle.fill" : "mic.fill")
                            .font(.system(size: 12, weight: .semibold))
                    }
                    Text(recording ? "完成语音" : "语音")
                        .font(.system(size: 11.5, weight: .semibold))
                }
                .foregroundStyle(recording ? Color.white : HubTheme.textPrimary)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(Capsule().fill(recording ? HubTheme.danger : HubTheme.surfaceElevated))
            }
        }
        .buttonStyle(.plain)
        .disabled(isDisabled && !controller.isActive)
        .accessibilityLabel(recording ? "停止并完成语音输入" : "开始语音输入")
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
                        Circle()
                            .fill(HubTheme.danger)
                            .frame(width: 8, height: 8)

                        VoiceMeterWaveformView(level: controller.audioLevel, active: controller.isRecording)

                        Text(controller.state == .requestingPermission ? "请求权限…" : "正在聆听 \(controller.formattedElapsed)")
                            .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(HubTheme.textPrimary)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 4)

                    Menu {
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
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "globe")
                                .font(.system(size: 10, weight: .semibold))
                            Text(controller.locale.shortLabel)
                                .font(.system(size: 11, weight: .semibold))
                        }
                        .foregroundStyle(HubTheme.textSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3.5)
                        .background(Capsule().fill(HubTheme.surfaceSubtle))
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
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(HubTheme.danger.opacity(0.11))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(HubTheme.danger.opacity(0.32), lineWidth: 1)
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
