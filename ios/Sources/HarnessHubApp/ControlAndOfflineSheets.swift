#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit

// MARK: - 1. NativeControlCenterSheet

public struct NativeControlCenterSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss

    // Endpoint inline add / edit state
    @State private var showAddCustomForm: Bool = false
    @State private var newEndpointName: String = ""
    @State private var newEndpointURL: String = ""
    @State private var newEndpointKind: HubRouteKind = .custom
    @State private var addEndpointError: String? = nil
    @State private var editingEndpoint: HubEndpoint? = nil
    @State private var isRacing: Bool = false
    @State private var showResetPresetsAlert: Bool = false

    // Auth form state
    @State private var loginUsername: String = "codex"
    @State private var loginPassword: String = ""
    @State private var saveToKeychain: Bool = true
    @State private var isLoadingDiagnostics: Bool = false

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        NavigationStack {
            Form {
                endpointsSection
                authAndSecuritySection
                appearanceSection
                diagnosticsAndOfflineSection
                Section("关于") {
                    if let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
                       let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String {
                        LabeledContent("App 版本", value: "\(version) (\(build))")
                            .monospacedDigit()
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle("连接与控制中心")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
            .onAppear {
                if let saved = coordinator.authStore.loadCredentials() {
                    loginUsername = saved.username
                    loginPassword = saved.password
                } else if !coordinator.username.isEmpty {
                    loginUsername = coordinator.username
                }
            }
            .sheet(item: $editingEndpoint) { ep in
                EndpointEditorSheet(coordinator: coordinator, endpoint: ep)
            }
            .alert("恢复默认预设通道？", isPresented: $showResetPresetsAlert) {
                Button("取消", role: .cancel) {}
                Button("恢复默认", role: .destructive) {
                    Task { await coordinator.resetEndpointsToPresets() }
                }
            } message: {
                Text("将重置通道列表为安装包默认预设，并重新进行多路径竞速。")
            }
        }
    }

    // MARK: Section 1 — 连接通道管理

    private var endpointsSection: some View {
        Section("连接通道管理") {
            HStack(spacing: 9) {
                Image(systemName: coordinator.isOfflineFallback ? "wifi.slash" : "network")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(coordinator.isOfflineFallback ? HubTheme.warn : HubTheme.ok)
                VStack(alignment: .leading, spacing: 2) {
                    Text(coordinator.networkSummary)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(HubTheme.textPrimary)
                    HStack(spacing: 6) {
                        HubPillTag(
                            coordinator.sseConnected ? "SSE 实时已连接" : "SSE 未连接",
                            color: coordinator.sseConnected ? HubTheme.ok : HubTheme.textSecondary
                        )
                        if coordinator.pinnedEndpointId != nil {
                            HubPillTag("已锁定节点", color: HubTheme.accent, icon: "pin.fill")
                        }
                    }
                }
            }
            .padding(.vertical, 2)

            ForEach(coordinator.endpoints) { ep in
                endpointRow(ep)
            }

            if coordinator.pinnedEndpointId != nil {
                Button {
                    Task {
                        isRacing = true
                        await coordinator.clearPinnedEndpoint()
                        isRacing = false
                    }
                } label: {
                    Label("解除锁定（自动竞速）", systemImage: "pin.slash")
                        .foregroundStyle(HubTheme.warn)
                }
            }

            DisclosureGroup(isExpanded: $showAddCustomForm) {
                VStack(alignment: .leading, spacing: 10) {
                    TextField("节点名称（如 公司 Tailscale）", text: $newEndpointName)
                    TextField("节点地址（如 http://host:18788）", text: $newEndpointURL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .font(.system(size: 13, design: .monospaced))
                    Picker("通道类型", selection: $newEndpointKind) {
                        ForEach(HubRouteKind.allCases, id: \.self) { kind in
                            Text(kind.badgeTitle).tag(kind)
                        }
                    }
                    if let err = addEndpointError {
                        Text(err)
                            .font(.system(size: 12))
                            .foregroundStyle(HubTheme.danger)
                    }
                    Button {
                        if let err = coordinator.addCustomEndpoint(
                            name: newEndpointName,
                            baseURL: newEndpointURL,
                            kind: newEndpointKind
                        ) {
                            addEndpointError = err
                        } else {
                            addEndpointError = nil
                            newEndpointName = ""
                            newEndpointURL = ""
                            newEndpointKind = .custom
                            showAddCustomForm = false
                            coordinator.showToast("已添加自定义节点并开始探测")
                        }
                    } label: {
                        Label("保存并探测", systemImage: "plus.circle.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.accent)
                    .disabled(newEndpointURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding(.vertical, 4)
            } label: {
                Label("添加自定义节点", systemImage: "plus.circle")
                    .foregroundStyle(HubTheme.accent)
            }

            Button {
                Task {
                    isRacing = true
                    await coordinator.raceAndConnect()
                    isRacing = false
                }
            } label: {
                HStack(spacing: 8) {
                    if isRacing {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "bolt.horizontal.circle")
                    }
                    Text(isRacing ? "正在并发探测所有通道…" : "重新竞速")
                }
            }
            .disabled(isRacing)

            Button(role: .destructive) {
                showResetPresetsAlert = true
            } label: {
                Label("恢复默认预设", systemImage: "arrow.counterclockwise")
            }
        }
    }

    private func endpointRow(_ ep: HubEndpoint) -> some View {
        let probe = coordinator.probeResults.first { $0.endpoint.id == ep.id }
        let isActive = coordinator.activeEndpoint.id == ep.id
        let isPinned = coordinator.pinnedEndpointId == ep.id

        return Button {
            guard ep.enabled else {
                coordinator.showToast("该通道已禁用，请先编辑启用", isError: true)
                return
            }
            Task {
                await coordinator.selectAndPinEndpoint(ep)
            }
        } label: {
            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(ep.name)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(ep.enabled ? HubTheme.textPrimary : HubTheme.textTertiary)
                            .lineLimit(1)
                        if isActive {
                            HubPillTag("当前", color: HubTheme.ok)
                        }
                        if isPinned {
                            HubPillTag("已锁", color: HubTheme.accent, icon: "pin.fill")
                        }
                        if !ep.enabled {
                            HubPillTag("已禁用", color: HubTheme.textTertiary)
                        }
                    }
                    HStack(spacing: 6) {
                        Text(ep.kind.badgeTitle)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(HubTheme.textTertiary)
                        Text(ep.baseURLString)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 6)
                if let probe {
                    if probe.reachable {
                        Text("\(probe.latencyMs) ms")
                            .font(.system(size: 12, weight: .bold, design: .monospaced))
                            .foregroundStyle(probe.latencyMs < 120 ? HubTheme.ok : HubTheme.warn)
                    } else {
                        Text(probe.errorSummary ?? "不可达")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(HubTheme.danger)
                            .lineLimit(1)
                    }
                }
            }
            .padding(.vertical, 2)
        }
        .buttonStyle(.plain)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if !ep.isBundledPreset {
                Button(role: .destructive) {
                    coordinator.deleteEndpoint(id: ep.id)
                } label: {
                    Label("删除", systemImage: "trash")
                }
            }
            Button {
                editingEndpoint = ep
            } label: {
                Label("编辑", systemImage: "pencil")
            }
            .tint(HubTheme.accent)
        }
        .contextMenu {
            Button {
                Task { await coordinator.selectAndPinEndpoint(ep) }
            } label: {
                Label("选中并锁定此通道", systemImage: "pin.fill")
            }
            Button {
                editingEndpoint = ep
            } label: {
                Label("编辑名称与地址", systemImage: "pencil")
            }
            Button {
                var copy = ep
                copy.enabled.toggle()
                _ = coordinator.updateEndpoint(copy)
            } label: {
                Label(ep.enabled ? "禁用此通道" : "启用此通道", systemImage: ep.enabled ? "pause.circle" : "play.circle")
            }
            if !ep.isBundledPreset {
                Button(role: .destructive) {
                    coordinator.deleteEndpoint(id: ep.id)
                } label: {
                    Label("删除自定义节点", systemImage: "trash")
                }
            }
        }
    }

    // MARK: Section 2 — 账号与安全

    private var authAndSecuritySection: some View {
        Section("账号与安全") {
            if coordinator.authenticated {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.shield.fill")
                        .font(.system(size: 20))
                        .foregroundStyle(HubTheme.ok)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("已登录：\(coordinator.username)")
                            .font(.system(size: 14.5, weight: .bold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Text(coordinator.activeEndpoint.baseURLString)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(1)
                    }
                }
                .padding(.vertical, 2)

                Button {
                    Task { await coordinator.logoutAndReset(clearKeychain: false) }
                } label: {
                    Label("退出登录", systemImage: "rectangle.portrait.and.arrow.right")
                        .foregroundStyle(HubTheme.warn)
                }

                Button(role: .destructive) {
                    Task {
                        await coordinator.logoutAndReset(clearKeychain: true)
                        loginPassword = ""
                    }
                } label: {
                    Label("清除已存密码并退出", systemImage: "key.slash.fill")
                }
            } else {
                TextField("用户名", text: $loginUsername)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("登录密码", text: $loginPassword)
                Toggle("保存到 Keychain（切网自动免密登录）", isOn: $saveToKeychain)
                    .tint(HubTheme.accent)

                if let err = coordinator.authErrorMessage, !err.isEmpty {
                    HStack(alignment: .top, spacing: 6) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(HubTheme.danger)
                            .padding(.top, 2)
                        Text(err)
                            .font(.system(size: 12.5))
                            .foregroundStyle(HubTheme.danger)
                    }
                }

                Button {
                    Task {
                        let ok = await coordinator.loginWithPassword(
                            username: loginUsername,
                            password: loginPassword,
                            saveToKeychain: saveToKeychain
                        )
                        if ok && saveToKeychain && coordinator.requireBiometricUnlock {
                            syncBiometricFlagToKeychain(true)
                        }
                    }
                } label: {
                    HStack(spacing: 8) {
                        if coordinator.isLoggingIn {
                            ProgressView()
                                .tint(.white)
                                .controlSize(.small)
                        } else {
                            Image(systemName: "lock.open.fill")
                        }
                        Text(coordinator.isLoggingIn ? "正在验证并同步会话…" : "立即登录")
                            .fontWeight(.semibold)
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(HubTheme.accent)
                .disabled(coordinator.isLoggingIn || loginPassword.isEmpty)
            }

            Toggle(
                "启动时启用 Face ID / 设备密码解锁",
                isOn: Binding(
                    get: { coordinator.requireBiometricUnlock },
                    set: { enabled in
                        coordinator.setRequireBiometricUnlock(enabled)
                        syncBiometricFlagToKeychain(enabled)
                    }
                )
            )
            .tint(HubTheme.accent)
        }
    }

    private func syncBiometricFlagToKeychain(_ enabled: Bool) {
        if var existing = coordinator.authStore.loadCredentials() {
            existing.biometricLockEnabled = enabled
            try? coordinator.authStore.saveCredentials(existing)
        }
    }

    // MARK: Section 3 — 外观与体验

    private var appearanceSection: some View {
        Section("外观与体验") {
            VStack(alignment: .leading, spacing: 8) {
                Text("应用外观")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(HubTheme.textSecondary)
                Picker(
                    "应用外观",
                    selection: Binding(
                        get: { coordinator.appearanceMode },
                        set: { mode in
                            coordinator.setAppearanceMode(mode)
                            coordinator.triggerHaptic(.light)
                        }
                    )
                ) {
                    ForEach(HubAppearanceMode.allCases) { mode in
                        Text(mode.title).tag(mode)
                    }
                }
                .pickerStyle(.segmented)
            }
            .padding(.vertical, 2)
        }
    }

    // MARK: Section 4 — 诊断与离线

    private var diagnosticsAndOfflineSection: some View {
        Section("诊断与离线") {
            HStack {
                Text("签名有效状态")
                Spacer()
                HubPillTag(coordinator.provisioningStatus.badgeText, color: provisioningColor)
            }

            if let exp = coordinator.provisioningStatus.expirationDate {
                HStack {
                    Text("证书到期时间")
                    Spacer()
                    Text(exp.formatted(date: .abbreviated, time: .shortened))
                        .font(.system(size: 12.5))
                        .foregroundStyle(HubTheme.textSecondary)
                }
            }

            if let diag = coordinator.bridgeDiagnostics {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("桥接服务诊断")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Spacer()
                        if diag.draining {
                            HubPillTag("排空维护中", color: HubTheme.danger)
                        } else if diag.needsReload {
                            HubPillTag("待重启加载新代码", color: HubTheme.warn)
                        } else {
                            HubPillTag("运行正常", color: HubTheme.ok)
                        }
                    }
                    Text("PID \(diag.pid) · 运行 \(HubTheme.formatDuration(seconds: diag.uptimeSec)) · RSS \(String(format: "%.1f", diag.rssMb))MB · Heap \(String(format: "%.1f", diag.heapUsedMb))MB")
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(HubTheme.textSecondary)
                    Text("SSE 客户端 \(diag.sseClients) · 在途运行 \(diag.activeRuns) · 监听会话 \(diag.watchedSessions)")
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(HubTheme.textTertiary)
                }
                .padding(.vertical, 2)
            } else if coordinator.authenticated {
                Button {
                    Task { await fetchDiagnosticsQuickly() }
                } label: {
                    HStack(spacing: 8) {
                        if isLoadingDiagnostics {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "stethoscope")
                        }
                        Text("读取桥接服务诊断")
                    }
                }
                .disabled(isLoadingDiagnostics)
            }

            Button {
                Task { await coordinator.sendTestNotification() }
            } label: {
                Label("发送测试通知", systemImage: "bell.badge")
            }

            NavigationLink {
                OfflineSnapshotListBody(coordinator: coordinator)
            } label: {
                HStack {
                    Label("打开离线快照库", systemImage: "archivebox")
                    Spacer()
                    Text("\(coordinator.offlineDatabase.sessions.count) 条")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                }
            }
        }
    }

    private var provisioningColor: Color {
        switch coordinator.provisioningStatus.urgency {
        case .healthy: return HubTheme.ok
        case .renewSoon: return HubTheme.warn
        case .critical, .expired: return HubTheme.danger
        case .unavailable: return HubTheme.textSecondary
        }
    }

    private func fetchDiagnosticsQuickly() async {
        isLoadingDiagnostics = true
        defer { isLoadingDiagnostics = false }
        if let diag = try? await coordinator.apiClient.fetchBridgeDiagnostics(endpoint: coordinator.activeEndpoint) {
            coordinator.bridgeDiagnostics = diag
        } else {
            coordinator.showToast("读取桥接诊断失败", isError: true)
        }
    }
}

// MARK: - EndpointEditorSheet

private struct EndpointEditorSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    let endpoint: HubEndpoint
    @Environment(\.dismiss) private var dismiss

    @State private var name: String = ""
    @State private var baseURLString: String = ""
    @State private var healthPath: String = "/api/bridge-health"
    @State private var kind: HubRouteKind = .custom
    @State private var enabled: Bool = true
    @State private var errorMessage: String? = nil

    var body: some View {
        NavigationStack {
            Form {
                Section("通道信息") {
                    TextField("名称", text: $name)
                    TextField("服务地址 (http:// 或 https://)", text: $baseURLString)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .font(.system(size: 13, design: .monospaced))
                    TextField("探活路径", text: $healthPath)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.system(size: 13, design: .monospaced))
                    Picker("类型", selection: $kind) {
                        ForEach(HubRouteKind.allCases, id: \.self) { k in
                            Text(k.badgeTitle).tag(k)
                        }
                    }
                    Toggle("启用此通道参与竞速", isOn: $enabled)
                        .tint(HubTheme.accent)
                }

                if let err = errorMessage {
                    Section {
                        Text(err)
                            .font(.system(size: 12.5))
                            .foregroundStyle(HubTheme.danger)
                    }
                }
            }
            .navigationTitle("编辑通道")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let updated = HubEndpoint(
                            id: endpoint.id,
                            name: name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? endpoint.name : name.trimmingCharacters(in: .whitespacesAndNewlines),
                            baseURLString: baseURLString,
                            healthPath: healthPath,
                            kind: kind,
                            enabled: enabled,
                            isBundledPreset: endpoint.isBundledPreset
                        )
                        if let err = coordinator.updateEndpoint(updated) {
                            errorMessage = err
                        } else {
                            coordinator.showToast("已更新通道「\(updated.name)」")
                            dismiss()
                        }
                    }
                    .fontWeight(.semibold)
                }
            }
            .onAppear {
                name = endpoint.name
                baseURLString = endpoint.baseURLString
                healthPath = endpoint.healthPath
                kind = endpoint.kind
                enabled = endpoint.enabled
            }
        }
    }
}

// MARK: - 2. OfflineSnapshotSheet

public struct OfflineSnapshotSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        NavigationStack {
            OfflineSnapshotListBody(coordinator: coordinator)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { dismiss() }
                    }
                }
        }
    }
}

private struct OfflineSnapshotListBody: View {
    @ObservedObject var coordinator: AppCoordinator
    @State private var showClearAlert: Bool = false

    var body: some View {
        Group {
            if coordinator.offlineDatabase.sessions.isEmpty {
                ContentUnavailableView(
                    "暂无离线会话快照",
                    systemImage: "archivebox",
                    description: Text("联网浏览或打开过的会话会自动缓存到本机，断网或切网时可在此离线查阅。")
                )
            } else {
                List {
                    Section("离线缓存摘要（上次同步：\(coordinator.offlineDatabase.updatedAt.formatted(date: .abbreviated, time: .shortened))）") {
                        ForEach(coordinator.offlineDatabase.sessions) { item in
                            let hasTranscript = coordinator.offlineDatabase.transcripts[item.id] != nil
                            NavigationLink {
                                OfflineSessionDetailView(coordinator: coordinator, item: item)
                            } label: {
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack(spacing: 6) {
                                        HubHarnessBadge(item.harness, compact: true)
                                        if hasTranscript {
                                            HubPillTag("含完整记录", color: HubTheme.ok, icon: "doc.text.fill")
                                        }
                                        Spacer(minLength: 4)
                                        if item.updatedAtMs > 0 {
                                            Text(HubTheme.relativeTime(fromMs: item.updatedAtMs))
                                                .font(.system(size: 11))
                                                .foregroundStyle(HubTheme.textTertiary)
                                        }
                                    }

                                    Text(item.title)
                                        .font(.system(size: 14.5, weight: .semibold))
                                        .foregroundStyle(HubTheme.textPrimary)
                                        .lineLimit(2)

                                    if !item.preview.isEmpty {
                                        Text(item.preview)
                                            .font(.system(size: 12.5))
                                            .foregroundStyle(HubTheme.textSecondary)
                                            .lineLimit(2)
                                    }
                                }
                                .padding(.vertical, 3)
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
            }
        }
        .background(HubTheme.canvas.ignoresSafeArea())
        .navigationTitle("离线会话快照")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("清空缓存", role: .destructive) {
                    showClearAlert = true
                }
                .disabled(coordinator.offlineDatabase.sessions.isEmpty && coordinator.offlineDatabase.transcripts.isEmpty)
            }
        }
        .alert("清空全部离线快照？", isPresented: $showClearAlert) {
            Button("取消", role: .cancel) {}
            Button("清空缓存", role: .destructive) {
                Task { await coordinator.clearOfflineCache() }
            }
        } message: {
            Text("将清除本地缓存的会话列表与完整正文记录（未发送的草稿会保留）。")
        }
    }
}

private struct OfflineSessionDetailView: View {
    @ObservedObject var coordinator: AppCoordinator
    let item: HubSessionSummary

    var body: some View {
        let transcript = coordinator.offlineDatabase.transcripts[item.id]
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        HubHarnessBadge(item.harness, compact: false)
                        if !item.model.isEmpty {
                            HubPillTag(item.model, color: HubTheme.textSecondary)
                        }
                        Spacer()
                        HubPillTag("离线只读", color: HubTheme.warn, icon: "wifi.slash")
                    }
                    if !item.cwd.isEmpty {
                        Text(item.cwd)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(HubTheme.textSecondary)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(HubTheme.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(HubTheme.border, lineWidth: 0.8)
                        )
                )

                if let transcript, !transcript.messages.isEmpty {
                    ForEach(transcript.messages) { msg in
                        offlineMessageCard(msg)
                    }
                } else {
                    ContentUnavailableView(
                        "尚未缓存完整正文",
                        systemImage: "doc.text.magnifyingglass",
                        description: Text("该会话目前仅保存了摘要，联网打开一次后会自动离线保存完整对话记录。")
                    )
                    .padding(.top, 24)
                }
            }
            .padding(14)
        }
        .background(HubTheme.canvas.ignoresSafeArea())
        .navigationTitle(item.title)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func offlineMessageCard(_ msg: HubMessageItem) -> some View {
        let isUser = msg.role == "user"
        let parsedUser: (quotes: [ParsedUserQuote], body: String) = isUser
            ? MarkdownBlockParser.parseUserQuotedPrefixDetailed(msg.text)
            : (quotes: [], body: msg.text)
        let roleColor: Color = {
            switch msg.role {
            case "user": return HubTheme.accent
            case "assistant": return HubTheme.ok
            case "tool": return HubTheme.warn
            default: return HubTheme.textSecondary
            }
        }()

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(msg.roleLabel)
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(roleColor)
                Spacer()
                if msg.timestampMs > 0 {
                    Text(HubTheme.clockTime(fromMs: msg.timestampMs))
                        .font(.system(size: 10.5))
                        .foregroundStyle(HubTheme.textTertiary)
                }
            }

            if isUser && !parsedUser.quotes.isEmpty {
                UserQuoteCardView(quotes: parsedUser.quotes)
            }

            let bodyText = isUser ? parsedUser.body : msg.text
            if !bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                RichMarkdownView(
                    text: bodyText,
                    sourceLabel: msg.roleLabel,
                    messageId: "offline-\(msg.id)",
                    allowPartialQuote: false
                )
            }

            if !msg.images.isEmpty {
                let coord = coordinator
                HubMessageImageGrid(
                    images: msg.images,
                    loadImage: { path in await coord.loadAuthenticatedMediaData(path: path) }
                )
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(isUser ? HubTheme.accent.opacity(0.09) : HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(isUser ? HubTheme.accent.opacity(0.25) : HubTheme.border, lineWidth: 0.8)
                )
        )
    }
}
#endif

