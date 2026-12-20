#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI

public struct NativeControlCenterSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss

    @State private var username: String = "codex"
    @State private var password: String = ""
    @State private var biometricEnabled: Bool = false
    @State private var customEndpointURL: String = ""
    @State private var authFeedback: String?

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section("NAS 服务器多路径竞速与 Tailscale 状态") {
                    HStack {
                        Image(systemName: coordinator.tailscaleStatus.isTunnelActive ? "network.badge.shield.half.filled" : "wifi")
                            .foregroundStyle(coordinator.tailscaleStatus.isTunnelActive ? .green : .cyan)
                        Text(coordinator.tailscaleStatus.summaryText)
                            .font(.system(size: 13.5))
                    }

                    ForEach(coordinator.endpoints) { ep in
                        let probe = coordinator.probeResults.first { $0.endpoint.id == ep.id }
                        Button {
                            Task {
                                await coordinator.switchEndpoint(to: ep, preserveCurrentRoute: true)
                                dismiss()
                            }
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(ep.name)
                                            .font(.system(size: 14, weight: .semibold))
                                            .foregroundStyle(.primary)
                                        if coordinator.activeEndpoint.id == ep.id {
                                            Text("当前使用")
                                                .font(.system(size: 10.5, weight: .bold))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(Capsule().fill(Color.cyan.opacity(0.2)))
                                                .foregroundStyle(.cyan)
                                        }
                                    }
                                    Text(ep.baseURLString)
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                if let probe {
                                    Text(probe.reachable ? "\(probe.latencyMs) ms" : (probe.errorSummary ?? "不可达"))
                                        .font(.system(size: 12.5, weight: .medium))
                                        .foregroundStyle(probe.reachable ? .green : .red)
                                }
                            }
                        }
                    }

                    HStack {
                        TextField("新增自定义地址 (如 http://100.x.y.z:18788)", text: $customEndpointURL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.system(size: 13, design: .monospaced))
                        Button("添加") {
                            let clean = HubEndpoint.normalizeBaseURL(customEndpointURL)
                            guard clean.hasPrefix("http") else { return }
                            var updated = coordinator.endpoints
                            updated.append(
                                HubEndpoint(
                                    id: "custom-\(Int(Date().timeIntervalSince1970))",
                                    name: "自定义节点",
                                    baseURLString: clean,
                                    healthPath: "/healthz",
                                    kind: .custom
                                )
                            )
                            coordinator.saveEndpoints(updated)
                            customEndpointURL = ""
                            Task { await coordinator.raceAndConnect(preserveCurrentRoute: true) }
                        }
                        .disabled(customEndpointURL.trimmingCharacters(in: .whitespaces).isEmpty)
                    }

                    Button {
                        Task { await coordinator.raceAndConnect(preserveCurrentRoute: true) }
                    } label: {
                        Label(coordinator.isProbing ? "正在并发探测延迟…" : "立即重新探测所有入口", systemImage: "bolt.horizontal.circle")
                    }
                }

                Section("Keychain 跨网免密登录与 Face ID") {
                    TextField("用户名", text: $username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("NAS Harness Hub 登录密码", text: $password)
                    Toggle("启动时启用 Face ID / 密码保护", isOn: $biometricEnabled)

                    Button("保存到 Keychain 并立即登录 NAS") {
                        let creds = HubStoredCredentials(
                            username: username.trimmingCharacters(in: .whitespacesAndNewlines),
                            password: password,
                            biometricLockEnabled: biometricEnabled
                        )
                        do {
                            try coordinator.keychainStore.saveCredentials(creds)
                            Task {
                                await coordinator.ensureAuthenticated(on: coordinator.activeEndpoint)
                                await coordinator.refreshHubData()
                                authFeedback = coordinator.authenticated ? "已通过 NAS 鉴权并同步 Cookie" : "保存成功，但当前服务器校验未通过"
                            }
                        } catch {
                            authFeedback = error.localizedDescription
                        }
                    }
                    if let authFeedback {
                        Text(authFeedback)
                            .font(.system(size: 12.5))
                            .foregroundStyle(coordinator.authenticated ? .green : .orange)
                    }
                }

                Section("免费 Apple ID 7 天自动续签与原生通知") {
                    HStack {
                        Text("签名有效状态")
                        Spacer()
                        Text(coordinator.provisioningStatus.badgeText)
                            .foregroundStyle(coordinator.provisioningStatus.urgency == .healthy ? .green : .orange)
                    }
                    if let exp = coordinator.provisioningStatus.expirationDate {
                        HStack {
                            Text("到期时间")
                            Spacer()
                            Text(exp.formatted(date: .abbreviated, time: .shortened))
                                .foregroundStyle(.secondary)
                        }
                    }
                    Text("自动续签说明：Mac 上 Sideloadly / AltServer 常驻守护会在手机连入同一 Wi-Fi 时自动静默续签（仅占 1 个免费 App ID）；外出时也可使用 SideStore + StosVPN 手机端独立自动续签。")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                    Button("发送原生测试通知（验证 HTTP 局域网/Tailscale 通知）") {
                        coordinator.postLocalNotification(
                            id: "test-\(Int(Date().timeIntervalSince1970))",
                            title: "Harness Hub 原生通知就绪",
                            body: "即使通过 HTTP 局域网或 Tailscale 连接 NAS，任务完成与待确认提醒均可正常弹出。",
                            deepLinkHash: "#/launchpad"
                        )
                    }
                    Button("打开本地离线会话快照库 (\(coordinator.offlineDatabase.sessions.count) 条)") {
                        dismiss()
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                            coordinator.showOfflineSheet = true
                        }
                    }
                }
            }
            .navigationTitle("连接与原生增强控制")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
            .onAppear {
                if let saved = coordinator.keychainStore.loadCredentials() {
                    username = saved.username
                    password = saved.password
                    biometricEnabled = saved.biometricLockEnabled
                } else {
                    username = coordinator.defaultUsername
                }
            }
        }
    }
}

public struct OfflineSnapshotSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        NavigationStack {
            List {
                Section("离线缓存摘要（上次同步：\(coordinator.offlineDatabase.updatedAt.formatted(date: .abbreviated, time: .shortened))）") {
                    ForEach(coordinator.offlineDatabase.sessions) { item in
                        NavigationLink {
                            offlineDetailView(for: item)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("\(item.harnessDisplayName) · \(item.title)")
                                    .font(.system(size: 14.5, weight: .semibold))
                                if !item.preview.isEmpty {
                                    Text(item.preview)
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("离线会话快照")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }

    @ViewBuilder
    private func offlineDetailView(for item: HubSessionSummary) -> some View {
        let transcript = coordinator.offlineDatabase.transcripts[item.id]
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let transcript {
                    ForEach(transcript.messages) { msg in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(msg.roleLabel)
                                .font(.system(size: 11.5, weight: .bold))
                                .foregroundStyle(.cyan)
                            Text(msg.text)
                                .font(.system(size: 14.5))
                                .textSelection(.enabled)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 10).fill(Color.white.opacity(0.06)))
                    }
                } else {
                    Text("该会话尚未缓存完整正文，联网打开一次后即自动离线保存。")
                        .font(.system(size: 13.5))
                        .foregroundStyle(.secondary)
                }
            }
            .padding()
        }
        .navigationTitle(item.title)
    }
}
#endif
