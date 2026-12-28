#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import SwiftUI
import UIKit

public struct RuntimeAndSubscriptionsView: View {
    @ObservedObject public var coordinator: AppCoordinator
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var cronQuery: String = ""
    @State private var expandedCronErrorIds: Set<String> = []
    @State private var expandedBreakdownIds: Set<String> = []
    @State private var isRefreshingFresh: Bool = false

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        let isWide = horizontalSizeClass == .regular
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    subscriptionsSection
                    gatewaysSection
                    macResourcesSection
                    cronJobsSection
                    bridgeDiagnosticsSection
                }
                .padding(.horizontal, isWide ? 24 : 16)
                .padding(.top, 12)
                .padding(.bottom, 28)
                .frame(maxWidth: isWide ? 1180 : .infinity)
                .frame(maxWidth: .infinity)
            }
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle("运行与订阅")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    RuntimeConnectionStatusPill(coordinator: coordinator)
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        coordinator.triggerHaptic(.light)
                        coordinator.showJumpPalette = true
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                    }
                    .accessibilityLabel("快速跳转")

                    Button {
                        coordinator.triggerHaptic(.light)
                        coordinator.showActivityInbox = true
                    } label: {
                        RuntimeActivityBellIcon(badgeCount: coordinator.totalActivityBadgeCount)
                    }
                    .accessibilityLabel("动态与审批通知")

                    Button {
                        Task { await triggerFreshRefresh() }
                    } label: {
                        HStack(spacing: 4) {
                            if isRefreshingFresh || coordinator.isLoadingRuntime {
                                ProgressView()
                                    .controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(.system(size: 12, weight: .semibold))
                            }
                            Text("刷新额度")
                                .font(.system(size: 12.5, weight: .semibold))
                        }
                        .foregroundStyle(HubTheme.accent)
                    }
                    .disabled(isRefreshingFresh || coordinator.isLoadingRuntime)
                }
            }
            .refreshable {
                await coordinator.refreshRuntimeAndSubscriptions(fresh: true)
            }

        }
    }

    private func triggerFreshRefresh() async {
        guard !isRefreshingFresh else { return }
        coordinator.triggerHaptic(.light)
        isRefreshingFresh = true
        defer { isRefreshingFresh = false }
        await coordinator.refreshRuntimeAndSubscriptions(fresh: true)
    }

    // MARK: - Section 1: 订阅与额度总览

    @ViewBuilder
    private var subscriptionsSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            RuntimeSectionHeader(
                title: "订阅与额度总览",
                icon: "creditcard.fill",
                iconColor: HubTheme.accent
            ) {
                if let sub = coordinator.subscriptionsSnapshot {
                    HStack(spacing: 6) {
                        if let updated = RuntimeFormatters.checkedAtLabel(sub.checkedAt) {
                            Text(updated)
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(HubTheme.textSecondary)
                        }
                        HubPillTag(
                            sub.cached ? "缓存" : "实时",
                            color: sub.cached ? HubTheme.warn : HubTheme.ok
                        )
                    }
                } else if coordinator.isLoadingRuntime {
                    ProgressView()
                        .controlSize(.small)
                }
            }

            if let sub = coordinator.subscriptionsSnapshot {
                subscriptionKPIGrid(sub)

                if sub.items.isEmpty {
                    RuntimeEmptyCard(
                        icon: "creditcard.trianglebadge.exclamationmark",
                        title: "暂无订阅卡片数据",
                        subtitle: "下拉或点击右上角「刷新额度」重新采集各端配额。"
                    )
                } else {
                    LazyVGrid(
                        columns: horizontalSizeClass == .regular
                            ? [GridItem(.flexible(), spacing: 12, alignment: .top), GridItem(.flexible(), spacing: 12, alignment: .top)]
                            : [GridItem(.flexible(), spacing: 12, alignment: .top)],
                        spacing: 12
                    ) {
                        ForEach(sub.items) { card in
                            SubscriptionCardView(
                                card: card,
                                isBreakdownExpanded: Binding(
                                    get: { expandedBreakdownIds.contains(card.id) },
                                    set: { isOpen in
                                        if isOpen {
                                            expandedBreakdownIds.insert(card.id)
                                        } else {
                                            expandedBreakdownIds.remove(card.id)
                                        }
                                    }
                                )
                            )
                        }
                    }
                }
            } else {
                RuntimeEmptyCard(
                    icon: "chart.bar.doc.horizontal",
                    title: coordinator.isLoadingRuntime ? "正在采集各端订阅与额度…" : "订阅额度尚未加载",
                    subtitle: coordinator.authenticated
                        ? "下拉页面或点击「刷新额度」实时探测 Copilot、反重力、Azure 与网关消耗。"
                        : "请先点击左上角状态胶囊完成服务器登录。",
                    actionTitle: coordinator.authenticated && !coordinator.isLoadingRuntime ? "立即加载" : nil
                ) {
                    Task { await triggerFreshRefresh() }
                }
            }
        }
    }

    @ViewBuilder
    private func subscriptionKPIGrid(_ sub: HubSubscriptionsSnapshot) -> some View {
        let copilotCard = sub.items.first { $0.id == "copilot_enterprise" || $0.accent.lowercased() == "copilot" }
        let agyCard = sub.items.first { $0.id == "antigravity_google" || $0.accent.lowercased() == "antigravity" }
        let azureCard = sub.items.first { $0.id == "azure_grant" || $0.accent.lowercased() == "azure" }

        let copilotValue: String = {
            if let pct = sub.copilotRemainingPct {
                return "剩 \(RuntimeFormatters.percentText(pct))%"
            }
            return copilotCard?.statusLabel.isEmpty == false ? copilotCard!.statusLabel : "--"
        }()

        let agyValue: String = {
            if let pct = sub.antigravityMinPct {
                return pct >= 100 ? "满额 100%" : "最低 \(RuntimeFormatters.percentText(pct))%"
            }
            return agyCard?.statusLabel.isEmpty == false ? agyCard!.statusLabel : "--"
        }()

        let azureValue: String = {
            if let usd = sub.azureRemainingUsd {
                return String(format: "$%.2f", usd)
            }
            return azureCard?.statusLabel.isEmpty == false ? azureCard!.statusLabel : "--"
        }()

        let azureSubtext: String = {
            if let pct = sub.azureRemainingPct {
                return "剩余 \(RuntimeFormatters.percentText(pct))%"
            }
            if let reset = azureCard?.resetLabel, !reset.isEmpty {
                return reset
            }
            return "赠金余额"
        }()

        let gatewayPrimary: String = {
            if let cost = sub.gatewayMonthCostUsd {
                return String(format: "$%.2f", cost)
            }
            return HubTheme.formatTokens(sub.gateway24hTokens)
        }()

        let gatewaySubtext: String = {
            let tokStr = HubTheme.formatTokens(sub.gateway24hTokens)
            if sub.gatewayMonthCostUsd != nil {
                return "本月 · 24h \(tokStr) tok"
            }
            return "近 24h 网关 Tokens"
        }()

        let alertTone: Color = sub.summaryLowCount > 0
            ? HubTheme.danger
            : (sub.summaryWarnCount > 0 ? HubTheme.warn : HubTheme.ok)

        let alertSummaryText: String = {
            if sub.summaryLowCount == 0 && sub.summaryWarnCount == 0 {
                return "全部健康"
            }
            if sub.summaryLowCount > 0 && sub.summaryWarnCount > 0 {
                return "\(sub.summaryLowCount) 低额 · \(sub.summaryWarnCount) 预警"
            }
            if sub.summaryLowCount > 0 {
                return "\(sub.summaryLowCount) 项低额度"
            }
            return "\(sub.summaryWarnCount) 项预警"
        }()

        VStack(spacing: 10) {
            LazyVGrid(
                columns: Array(
                    repeating: GridItem(.flexible(), spacing: 10),
                    count: horizontalSizeClass == .regular ? 4 : 2
                ),
                spacing: 10
            ) {
                RuntimeKPITile(
                    title: "Copilot 池",
                    value: copilotValue,
                    subtitle: copilotCard?.resetLabel.isEmpty == false ? copilotCard!.resetLabel : "多端共用配额",
                    valueColor: HubTheme.quotaColor(pct: sub.copilotRemainingPct),
                    accentColor: HubTheme.harnessColor("copilot")
                )

                RuntimeKPITile(
                    title: "Antigravity 最低",
                    value: agyValue,
                    subtitle: agyCard?.resetLabel.isEmpty == false ? agyCard!.resetLabel : "多窗口配额",
                    valueColor: HubTheme.quotaColor(pct: sub.antigravityMinPct),
                    accentColor: HubTheme.harnessColor("antigravity")
                )

                RuntimeKPITile(
                    title: "Azure 剩余",
                    value: azureValue,
                    subtitle: azureSubtext,
                    valueColor: sub.azureRemainingPct != nil
                        ? HubTheme.quotaColor(pct: sub.azureRemainingPct)
                        : HubTheme.harnessColor("azure"),
                    accentColor: HubTheme.harnessColor("azure")
                )

                RuntimeKPITile(
                    title: "24h Tokens / 本月",
                    value: gatewayPrimary,
                    subtitle: gatewaySubtext,
                    valueColor: HubTheme.textPrimary,
                    accentColor: HubTheme.accent
                )
            }

            HStack(spacing: 10) {
                Image(systemName: sub.summaryLowCount > 0 ? "exclamationmark.triangle.fill" : (sub.summaryWarnCount > 0 ? "exclamationmark.circle.fill" : "checkmark.shield.fill"))
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(alertTone)

                VStack(alignment: .leading, spacing: 2) {
                    Text("低额度告警计数")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                    Text(alertSummaryText)
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(alertTone)
                }

                Spacer(minLength: 8)

                HStack(spacing: 6) {
                    HubPillTag("低额 \(sub.summaryLowCount)", color: sub.summaryLowCount > 0 ? HubTheme.danger : HubTheme.textSecondary)
                    HubPillTag("预警 \(sub.summaryWarnCount)", color: sub.summaryWarnCount > 0 ? HubTheme.warn : HubTheme.textSecondary)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(HubTheme.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(
                                (sub.summaryLowCount > 0 || sub.summaryWarnCount > 0)
                                    ? alertTone.opacity(0.35)
                                    : HubTheme.border,
                                lineWidth: 1
                            )
                    )
            )
        }
    }

    // MARK: - Section 2: 七端引擎与通道探活

    @ViewBuilder
    private var gatewaysSection: some View {
        let gateways = coordinator.overviewSnapshot?.gateways ?? []
        let onlineCount = gateways.filter(\.ok).count
        let summaryColor: Color = {
            if gateways.isEmpty { return HubTheme.textSecondary }
            if onlineCount == gateways.count { return HubTheme.ok }
            if onlineCount == 0 { return HubTheme.danger }
            return HubTheme.warn
        }()

        VStack(alignment: .leading, spacing: 12) {
            RuntimeSectionHeader(
                title: "七端引擎与通道探活",
                icon: "network",
                iconColor: HubTheme.ok
            ) {
                if !gateways.isEmpty {
                    HubPillTag("在线 \(onlineCount)/\(gateways.count)", color: summaryColor)
                }
            }

            if gateways.isEmpty {
                RuntimeEmptyCard(
                    icon: "antenna.radiowaves.left.and.right.slash",
                    title: coordinator.isLoadingRuntime ? "正在探测各端引擎与通道…" : "暂无探活数据",
                    subtitle: "刷新后将展示 Codex、OpenClaw、Copilot、反重力、Muse、Claude 与 Gemini 通道状态。"
                )
            } else {
                LazyVGrid(
                    columns: Array(
                        repeating: GridItem(.flexible(), spacing: 10),
                        count: horizontalSizeClass == .regular ? 3 : 2
                    ),
                    spacing: 10
                ) {
                    ForEach(gateways) { gw in
                        GatewayProbeCardView(probe: gw)
                    }
                }
            }
        }
    }

    // MARK: - Section 3: Mac 主机资源水位

    @ViewBuilder
    private var macResourcesSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            RuntimeSectionHeader(
                title: "Mac 主机资源水位",
                icon: "desktopcomputer",
                iconColor: HubTheme.harnessColor("codex")
            ) {
                if let host = coordinator.overviewSnapshot?.macResources?.hostname, !host.isEmpty {
                    HubPillTag(host, color: HubTheme.textSecondary, icon: "server.rack")
                }
            }

            if let mac = coordinator.overviewSnapshot?.macResources {
                MacResourcesCardView(resources: mac)
            } else {
                RuntimeEmptyCard(
                    icon: "cpu",
                    title: coordinator.isLoadingRuntime ? "正在读取宿主机水位…" : "暂无 Mac 资源指标",
                    subtitle: "包含处理器负载、物理内存、Swap、根卷可用空间与连续运行时长。"
                )
            }
        }
    }

    // MARK: - Section 4: OpenClaw 定时任务 (Cron) 看板

    private var filteredCronJobs: [HubCronJob] {
        let jobs = coordinator.overviewSnapshot?.cronJobs ?? []
        let query = cronQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !query.isEmpty else { return jobs }
        return jobs.filter { job in
            job.name.lowercased().contains(query)
                || job.agentId.lowercased().contains(query)
                || job.description.lowercased().contains(query)
        }
    }

    @ViewBuilder
    private var cronJobsSection: some View {
        let allJobs = coordinator.overviewSnapshot?.cronJobs ?? []
        let failingCount = allJobs.filter { $0.consecutiveErrors > 0 }.count
        let filtered = filteredCronJobs

        VStack(alignment: .leading, spacing: 12) {
            RuntimeSectionHeader(
                title: "OpenClaw 定时任务 (Cron)",
                icon: "clock.arrow.circlepath",
                iconColor: HubTheme.harnessColor("openclaw")
            ) {
                HStack(spacing: 6) {
                    if failingCount > 0 {
                        HubPillTag("异常 \(failingCount)", color: HubTheme.danger)
                    }
                    HubPillTag("\(filtered.count)/\(allJobs.count)", color: HubTheme.textSecondary)
                }
            }

            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(HubTheme.textTertiary)
                TextField("按任务名、Agent 或描述筛选 Cron…", text: $cronQuery)
                    .font(.system(size: 13.5))
                    .foregroundStyle(HubTheme.textPrimary)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                if !cronQuery.isEmpty {
                    Button {
                        cronQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 14))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(HubTheme.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(HubTheme.border, lineWidth: 1)
                    )
            )

            if allJobs.isEmpty {
                RuntimeEmptyCard(
                    icon: "calendar.badge.clock",
                    title: coordinator.isLoadingRuntime ? "正在加载定时任务…" : "暂无定时任务记录",
                    subtitle: "连接 OpenClaw Gateway 后将展示各 Agent 的 Cron 调度与执行状态。"
                )
            } else if filtered.isEmpty {
                RuntimeEmptyCard(
                    icon: "line.3.horizontal.decrease.circle",
                    title: "无匹配的定时任务",
                    subtitle: "请更换关键词，或清空搜索条件查看全部 \(allJobs.count) 项任务。"
                )
            } else {
                LazyVGrid(
                    columns: horizontalSizeClass == .regular
                        ? [GridItem(.flexible(), spacing: 10, alignment: .top), GridItem(.flexible(), spacing: 10, alignment: .top)]
                        : [GridItem(.flexible(), spacing: 10, alignment: .top)],
                    spacing: 10
                ) {
                    ForEach(filtered) { job in
                        CronJobCardView(
                            job: job,
                            isErrorExpanded: Binding(
                                get: { expandedCronErrorIds.contains(job.id) },
                                set: { isOpen in
                                    if isOpen {
                                        expandedCronErrorIds.insert(job.id)
                                    } else {
                                        expandedCronErrorIds.remove(job.id)
                                    }
                                }
                            )
                        )
                    }
                }
            }
        }
    }

    // MARK: - Section 5: 桥接诊断 (Bridge Diagnostics)

    @ViewBuilder
    private var bridgeDiagnosticsSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            RuntimeSectionHeader(
                title: "桥接诊断 (Bridge)",
                icon: "wrench.and.screwdriver.fill",
                iconColor: HubTheme.textSecondary
            ) {
                if let diag = coordinator.bridgeDiagnostics {
                    if diag.draining {
                        HubPillTag("排空中", color: HubTheme.danger, icon: "pause.circle.fill")
                    } else if diag.needsReload {
                        HubPillTag("需重载", color: HubTheme.warn, icon: "exclamationmark.triangle.fill")
                    } else {
                        HubPillTag("正常", color: HubTheme.ok, icon: "checkmark.circle.fill")
                    }
                }
            }

            if let diag = coordinator.bridgeDiagnostics {
                BridgeDiagnosticsCardView(
                    diagnostics: diag,
                    onCopyDigest: { label, digest in
                        UIPasteboard.general.string = digest
                        coordinator.triggerHaptic(.light)
                        coordinator.showToast("已复制 \(label)")
                    }
                )
            } else {
                RuntimeEmptyCard(
                    icon: "waveform.path.ecg",
                    title: coordinator.isLoadingRuntime ? "正在读取桥接诊断…" : "暂无桥接诊断信息",
                    subtitle: "包含进程 PID、运行时长、内存占用、SSE 连接数、活跃运行及代码摘要一致性。"
                )
            }
        }
    }
}

// MARK: - Shared Private Components for Runtime Tab

private struct RuntimeConnectionStatusPill: View {
    @ObservedObject var coordinator: AppCoordinator

    private var dotColor: Color {
        if coordinator.isOfflineFallback { return HubTheme.warn }
        if !coordinator.authenticated { return HubTheme.danger }
        return coordinator.sseConnected ? HubTheme.ok : HubTheme.accent
    }

    var body: some View {
        Button {
            coordinator.triggerHaptic(.light)
            coordinator.showControlSheet = true
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 7, height: 7)
                Text(coordinator.statusCapsuleText)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                Capsule()
                    .fill(HubTheme.surfaceElevated)
                    .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
            )
            .frame(maxWidth: 124, alignment: .leading)
        }
    }
}

private struct RuntimeActivityBellIcon: View {
    let badgeCount: Int

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Image(systemName: badgeCount > 0 ? "bell.badge.fill" : "bell")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(badgeCount > 0 ? HubTheme.warn : HubTheme.textPrimary)

            if badgeCount > 0 {
                Text(badgeCount > 99 ? "99+" : "\(badgeCount)")
                    .font(.system(size: 9, weight: .bold).monospacedDigit())
                    .foregroundStyle(.white)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(HubTheme.danger))
                    .offset(x: 8, y: -6)
            }
        }
        .padding(.top, badgeCount > 0 ? 3 : 0)
        .padding(.trailing, badgeCount > 0 ? 7 : 0)
    }
}

private struct RuntimeSectionHeader<Trailing: View>: View {
    let title: String
    let icon: String
    let iconColor: Color
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(iconColor)
            Text(title)
                .font(.system(size: 15.5, weight: .bold))
                .foregroundStyle(HubTheme.textPrimary)
            Spacer(minLength: 6)
            trailing()
        }
    }
}

private struct RuntimeEmptyCard: View {
    let icon: String
    let title: String
    let subtitle: String
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 24, weight: .medium))
                .foregroundStyle(HubTheme.textTertiary)
            Text(title)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(HubTheme.textPrimary)
            Text(subtitle)
                .font(.system(size: 12.5))
                .foregroundStyle(HubTheme.textSecondary)
                .multilineTextAlignment(.center)
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .font(.system(size: 13, weight: .semibold))
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.accent)
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.vertical, 20)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }
}

private struct RuntimeKPITile: View {
    let title: String
    let value: String
    let subtitle: String
    let valueColor: Color
    let accentColor: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Circle()
                    .fill(accentColor)
                    .frame(width: 6, height: 6)
                Text(title)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
            }

            Text(value)
                .font(.system(size: 18, weight: .bold).monospacedDigit())
                .foregroundStyle(valueColor)
                .lineLimit(1)
                .minimumScaleFactor(0.78)

            Text(subtitle)
                .font(.system(size: 11))
                .foregroundStyle(HubTheme.textTertiary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }
}

private struct RuntimeProgressBar: View {
    let ratio: Double
    let color: Color
    var isUnlimited: Bool = false
    var height: CGFloat = 7

    var body: some View {
        GeometryReader { geo in
            let clamped = isUnlimited ? 1.0 : max(0.0, min(1.0, ratio))
            let width = max(clamped > 0 ? 4 : 0, geo.size.width * clamped)

            ZStack(alignment: .leading) {
                Capsule()
                    .fill(HubTheme.surfaceSubtle)

                if isUnlimited {
                    Capsule()
                        .fill(
                            LinearGradient(
                                colors: [Color.cyan, HubTheme.accent],
                                startPoint: .leading,
                                endPoint: .trailing
                            )
                        )
                        .frame(width: geo.size.width)
                } else if clamped > 0 {
                    Capsule()
                        .fill(color)
                        .frame(width: width)
                }
            }
        }
        .frame(height: height)
    }
}

// MARK: - Subscription Card

private struct SubscriptionCardView: View {
    let card: HubSubscriptionCard
    @Binding var isBreakdownExpanded: Bool

    private var brandColor: Color {
        let key = card.accent.isEmpty ? card.id : card.accent
        return HubTheme.harnessColor(key)
    }

    private var statusColor: Color {
        RuntimeFormatters.statusColor(card.status)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 8) {
                    RoundedRectangle(cornerRadius: 2, style: .continuous)
                        .fill(brandColor)
                        .frame(width: 4, height: 22)

                    VStack(alignment: .leading, spacing: 4) {
                        HubFlowLayout(horizontalSpacing: 6, verticalSpacing: 4) {
                            Text(card.name)
                                .font(.system(size: 15, weight: .bold))
                                .foregroundStyle(HubTheme.textPrimary)
                                .lineLimit(2)

                            if !card.tier.isEmpty {
                                HubPillTag(card.tier, color: brandColor)
                            }
                        }
                    }
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                    if !card.statusLabel.isEmpty || !card.status.isEmpty {
                        HubPillTag(
                            card.statusLabel.isEmpty ? card.status : card.statusLabel,
                            color: statusColor
                        )
                        .fixedSize()
                    }
                }

                if !card.account.isEmpty || !card.resetLabel.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            if !card.account.isEmpty {
                                HubPillTag(card.account, color: HubTheme.textSecondary, icon: "person.crop.circle")
                            }
                            if !card.resetLabel.isEmpty {
                                HubPillTag(card.resetLabel, color: HubTheme.textSecondary, icon: "clock")
                            }
                        }
                    }
                }

                if !card.sharedBy.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            Text("适用端")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(HubTheme.textTertiary)
                            ForEach(card.sharedBy, id: \.self) { harness in
                                HubPillTag(harness, color: HubTheme.harnessColor(harness))
                            }
                        }
                    }
                }
            }

            if !card.bars.isEmpty {
                VStack(spacing: 10) {
                    ForEach(card.bars) { bar in
                        SubscriptionQuotaBarRow(bar: bar)
                    }
                }
            }

            if !card.metrics.isEmpty {
                LazyVGrid(
                    columns: [
                        GridItem(.flexible(), spacing: 8),
                        GridItem(.flexible(), spacing: 8),
                    ],
                    spacing: 8
                ) {
                    ForEach(card.metrics) { metric in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(metric.label)
                                .font(.system(size: 11))
                                .foregroundStyle(HubTheme.textSecondary)
                                .lineLimit(1)
                            Text(metric.value)
                                .font(.system(size: 13.5, weight: .semibold).monospacedDigit())
                                .foregroundStyle(HubTheme.textPrimary)
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                            if !metric.sub.isEmpty {
                                Text(metric.sub)
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(HubTheme.textTertiary)
                                    .lineLimit(2)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(HubTheme.surfaceElevated)
                        )
                    }
                }
            }

            if !card.breakdown.isEmpty {
                DisclosureGroup(isExpanded: $isBreakdownExpanded) {
                    VStack(spacing: 7) {
                        ForEach(card.breakdown) { row in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(HubTheme.cleanModelDisplayLabel(row.label))
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(HubTheme.textSecondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                                VStack(alignment: .trailing, spacing: 2) {
                                    Text(row.value)
                                        .font(.system(size: 12.5, weight: .semibold).monospacedDigit())
                                        .foregroundStyle(
                                            row.tone.lowercased() == "muted" || row.tone.isEmpty
                                                ? HubTheme.textPrimary
                                                : RuntimeFormatters.statusColor(row.tone)
                                        )
                                        .lineLimit(1)
                                    if !row.sub.isEmpty {
                                        Text(row.sub)
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(HubTheme.textTertiary)
                                            .lineLimit(1)
                                    }
                                }
                                .fixedSize(horizontal: true, vertical: false)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                    .padding(.top, 8)
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "list.bullet.rectangle")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(brandColor)
                        Text(card.breakdownTitle.isEmpty ? "明细拆分" : card.breakdownTitle)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Text("(\(card.breakdown.count))")
                            .font(.system(size: 11.5).monospacedDigit())
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                }
                .tint(HubTheme.textSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(HubTheme.surfaceSubtle)
                )
            }

            if !card.note.isEmpty || !card.source.isEmpty {
                Divider()
                    .overlay(HubTheme.border)
                VStack(alignment: .leading, spacing: 4) {
                    if !card.note.isEmpty {
                        Text(card.note)
                            .font(.system(size: 11.5))
                            .foregroundStyle(HubTheme.textSecondary)
                    }
                    if !card.source.isEmpty {
                        Text("来源 · \(card.source)")
                            .font(.system(size: 10.5))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                }
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }
}

private struct SubscriptionQuotaBarRow: View {
    let bar: HubSubscriptionBar

    private var effectiveRemainingPct: Double? {
        if let rem = bar.remainingPct {
            return max(0, min(100, rem))
        }
        if let used = bar.usedPct {
            return max(0, min(100, 100 - used))
        }
        return nil
    }

    private var barColor: Color {
        bar.unlimited ? Color.cyan : HubTheme.quotaColor(pct: effectiveRemainingPct)
    }

    private var valueLabel: String {
        if bar.unlimited { return "无限" }
        if let pct = effectiveRemainingPct {
            return "\(RuntimeFormatters.percentText(pct))%"
        }
        return "--"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(bar.label)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(2)

                if !bar.window.isEmpty && !bar.label.localizedCaseInsensitiveContains(bar.window) {
                    Text(bar.window)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(HubTheme.textTertiary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(HubTheme.surfaceSubtle))
                }

                Spacer(minLength: 6)

                Text(valueLabel)
                    .font(.system(size: 12.5, weight: .bold).monospacedDigit())
                    .foregroundStyle(barColor)
            }

            RuntimeProgressBar(
                ratio: (effectiveRemainingPct ?? 0) / 100.0,
                color: barColor,
                isUnlimited: bar.unlimited,
                height: 7
            )

            if !bar.detail.isEmpty || !bar.subtext.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    if !bar.detail.isEmpty {
                        Text(bar.detail)
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(2)
                    }
                    Spacer(minLength: 4)
                    if !bar.subtext.isEmpty {
                        Text(bar.subtext)
                            .font(.system(size: 11))
                            .foregroundStyle(HubTheme.textTertiary)
                            .multilineTextAlignment(.trailing)
                            .lineLimit(2)
                    }
                }
            }
        }
    }
}

// MARK: - Gateway Probe Card

private struct GatewayProbeCardView: View {
    let probe: HubGatewayProbe

    private var latencyColor: Color {
        guard let ms = probe.latencyMs else { return HubTheme.textSecondary }
        if ms < 150 { return HubTheme.ok }
        if ms < 500 { return HubTheme.warn }
        return HubTheme.danger
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 6) {
                Circle()
                    .fill(probe.ok ? HubTheme.ok : HubTheme.danger)
                    .frame(width: 8, height: 8)
                    .padding(.top, 4)

                Text(probe.name)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 6) {
                HubPillTag(
                    probe.statusText.isEmpty ? (probe.ok ? "在线" : "离线") : probe.statusText,
                    color: probe.ok ? HubTheme.ok : HubTheme.danger
                )

                if let ms = probe.latencyMs {
                    Text("\(ms) ms")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced).monospacedDigit())
                        .foregroundStyle(latencyColor)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2.5)
                        .background(Capsule().fill(latencyColor.opacity(0.12)))
                }
            }

            if !probe.detail.isEmpty {
                Text(probe.detail)
                    .font(.system(size: 11.5))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(2)
            }

            if !probe.meta.isEmpty {
                Text(probe.meta)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(HubTheme.textTertiary)
                    .lineLimit(2)
            }

            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(probe.ok ? HubTheme.border : HubTheme.danger.opacity(0.32), lineWidth: 1)
                )
        )
    }
}

// MARK: - Mac Resources Card

private struct MacResourcesCardView: View {
    let resources: HubMacResources

    private var cpuRatio: Double {
        let cores = Double(max(1, resources.cpuCores))
        return max(0, min(1, resources.load1m / cores))
    }

    private var memRatio: Double {
        guard resources.memTotalGiB > 0 else { return 0 }
        return max(0, min(1, resources.memUsedGiB / resources.memTotalGiB))
    }

    private var swapRatio: Double {
        guard resources.swapTotalGiB > 0 else { return 0 }
        return max(0, min(1, resources.swapUsedGiB / resources.swapTotalGiB))
    }

    private var diskRatio: Double {
        max(0, min(1, resources.diskUsedPct / 100.0))
    }

    private func usageColor(_ ratio: Double) -> Color {
        if ratio >= 0.88 { return HubTheme.danger }
        if ratio >= 0.70 { return HubTheme.warn }
        return HubTheme.ok
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(resources.cpuModel.isEmpty ? "Mac 宿主机" : resources.cpuModel)
                        .font(.system(size: 14.5, weight: .bold))
                        .foregroundStyle(HubTheme.textPrimary)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            if !resources.hostname.isEmpty {
                                HubPillTag(resources.hostname, color: HubTheme.textSecondary, icon: "desktopcomputer")
                            }
                            if resources.cpuCores > 0 {
                                HubPillTag("\(resources.cpuCores) 核心", color: HubTheme.accent, icon: "cpu")
                            }
                            if resources.uptimeSec > 0 {
                                HubPillTag("运行 \(RuntimeFormatters.uptimeText(seconds: resources.uptimeSec))", color: HubTheme.textSecondary, icon: "timer")
                            }
                        }
                    }
                }
                Spacer(minLength: 4)
            }

            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text("CPU 平均负载 (1m / 5m / 15m)")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                    Spacer()
                    Text(String(format: "%.2f / %.2f / %.2f", resources.load1m, resources.load5m, resources.load15m))
                        .font(.system(size: 12.5, weight: .semibold, design: .monospaced).monospacedDigit())
                        .foregroundStyle(HubTheme.textPrimary)
                }
                RuntimeProgressBar(ratio: cpuRatio, color: usageColor(cpuRatio), height: 7)
            }

            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text("物理内存")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                    Spacer()
                    Text(
                        String(
                            format: "%.1f / %.1f GiB (%.0f%%)",
                            resources.memUsedGiB,
                            resources.memTotalGiB,
                            memRatio * 100
                        )
                    )
                    .font(.system(size: 12.5, weight: .semibold, design: .monospaced).monospacedDigit())
                    .foregroundStyle(HubTheme.textPrimary)
                }
                RuntimeProgressBar(ratio: memRatio, color: usageColor(memRatio), height: 7)
            }

            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text("Swap 交换区")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                    Spacer()
                    Text(
                        resources.swapTotalGiB > 0
                            ? String(format: "%.2f / %.2f GiB", resources.swapUsedGiB, resources.swapTotalGiB)
                            : String(format: "%.2f GiB 已用", resources.swapUsedGiB)
                    )
                    .font(.system(size: 12.5, weight: .semibold, design: .monospaced).monospacedDigit())
                    .foregroundStyle(HubTheme.textPrimary)
                }
                RuntimeProgressBar(ratio: swapRatio, color: usageColor(swapRatio), height: 6)
            }

            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text("根卷空间 (Disk Root)")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(HubTheme.textSecondary)
                    Spacer()
                    Text(
                        String(
                            format: "%.1f GiB 可用 · %.0f%%",
                            resources.diskFreeGiB,
                            resources.diskUsedPct
                        )
                    )
                    .font(.system(size: 12.5, weight: .semibold, design: .monospaced).monospacedDigit())
                    .foregroundStyle(usageColor(diskRatio))
                }
                RuntimeProgressBar(ratio: diskRatio, color: usageColor(diskRatio), height: 7)
                if resources.diskTotalGiB > 0 {
                    Text(String(format: "总容量 %.0f GiB", resources.diskTotalGiB))
                        .font(.system(size: 10.5))
                        .foregroundStyle(HubTheme.textTertiary)
                }
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }
}

// MARK: - Cron Job Card

private struct CronJobCardView: View {
    let job: HubCronJob
    @Binding var isErrorExpanded: Bool

    private var statusColor: Color {
        RuntimeFormatters.statusColor(job.status)
    }

    private var lastRunText: String {
        let rel = HubTheme.relativeTime(fromMs: job.lastStartedAtMs)
        let clk = HubTheme.clockTime(fromMs: job.lastStartedAtMs)
        if rel.isEmpty && clk.isEmpty { return "尚未运行" }
        if rel.isEmpty { return clk }
        if clk.isEmpty { return rel }
        return "\(rel) (\(clk))"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Circle()
                    .fill(job.enabled ? HubTheme.ok : HubTheme.textTertiary)
                    .frame(width: 8, height: 8)
                    .padding(.top, 5)

                VStack(alignment: .leading, spacing: 3) {
                    Text(job.name)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(job.enabled ? HubTheme.textPrimary : HubTheme.textSecondary)
                        .lineLimit(2)

                    if !job.description.isEmpty {
                        Text(job.description)
                            .font(.system(size: 12))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(2)
                    }
                }

                Spacer(minLength: 6)

                HubPillTag(job.status.isEmpty ? "never" : job.status, color: statusColor)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    HubPillTag(job.agentId.isEmpty ? "main" : job.agentId, color: HubTheme.harnessColor("openclaw"), icon: "cpu")

                    if !job.schedule.isEmpty {
                        Text(job.schedule)
                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                            .foregroundStyle(HubTheme.textSecondary)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Capsule().fill(HubTheme.surfaceElevated))
                    }

                    if !job.enabled {
                        HubPillTag("已停用", color: HubTheme.textTertiary)
                    }

                    if job.consecutiveErrors > 0 {
                        HubPillTag("连续失败 \(job.consecutiveErrors)", color: HubTheme.danger, icon: "exclamationmark.triangle.fill")
                    }
                }
            }

            HStack(spacing: 12) {
                Label(lastRunText, systemImage: "clock")
                    .font(.system(size: 11.5))
                    .foregroundStyle(HubTheme.textSecondary)

                Spacer()

                if let durationMs = job.durationMs, durationMs > 0 {
                    Label(RuntimeFormatters.durationMsText(durationMs), systemImage: "stopwatch")
                        .font(.system(size: 11.5, design: .monospaced).monospacedDigit())
                        .foregroundStyle(HubTheme.textTertiary)
                }
            }

            if !job.errorText.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Button {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            isErrorExpanded.toggle()
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "exclamationmark.octagon.fill")
                                .font(.system(size: 11.5))
                                .foregroundStyle(HubTheme.danger)
                            Text("最近错误日志")
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(HubTheme.danger)
                            Spacer()
                            Image(systemName: isErrorExpanded ? "chevron.up" : "chevron.down")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(HubTheme.danger.opacity(0.85))
                        }
                    }
                    .buttonStyle(.plain)

                    if isErrorExpanded {
                        Text(job.errorText)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(HubTheme.textPrimary)
                            .multilineTextAlignment(.leading)
                            .textSelection(.enabled)
                    } else {
                        Text(job.errorText)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(HubTheme.textPrimary)
                            .multilineTextAlignment(.leading)
                            .lineLimit(2)
                            .onTapGesture {
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    isErrorExpanded = true
                                }
                            }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(HubTheme.danger.opacity(0.10))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(HubTheme.danger.opacity(0.28), lineWidth: 1)
                        )
                )
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(job.consecutiveErrors > 0 ? HubTheme.danger.opacity(0.32) : HubTheme.border, lineWidth: 1)
                )
        )
    }
}

// MARK: - Bridge Diagnostics Card

private struct BridgeDiagnosticsCardView: View {
    let diagnostics: HubBridgeDiagnostics
    let onCopyDigest: (String, String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if diagnostics.draining {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "pause.circle.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(HubTheme.danger)
                    VStack(alignment: .leading, spacing: 3) {
                        Text("桥接服务排空维护中 (Draining)")
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(HubTheme.danger)
                        let parts = [
                            diagnostics.reason.isEmpty ? nil : diagnostics.reason,
                            "待接入 \(diagnostics.pendingAdmissions)",
                            diagnostics.retryAfterSec > 0 ? "建议 \(diagnostics.retryAfterSec)s 后重试" : nil,
                        ].compactMap { $0 }
                        Text(parts.joined(separator: " · "))
                            .font(.system(size: 11.5))
                            .foregroundStyle(HubTheme.textPrimary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(HubTheme.danger.opacity(0.12))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(HubTheme.danger.opacity(0.32), lineWidth: 1)
                        )
                )
            }

            if diagnostics.needsReload {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(HubTheme.warn)
                    Text("磁盘代码摘要与当前运行实例不一致，需按安全窗口重启 Bridge")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(HubTheme.warn)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(HubTheme.warn.opacity(0.12))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(HubTheme.warn.opacity(0.32), lineWidth: 1)
                        )
                )
            }

            LazyVGrid(
                columns: [
                    GridItem(.flexible(), spacing: 8),
                    GridItem(.flexible(), spacing: 8),
                ],
                spacing: 8
            ) {
                diagMetricCell(title: "进程 PID", value: diagnostics.pid > 0 ? "\(diagnostics.pid)" : "--")
                diagMetricCell(title: "运行时长", value: RuntimeFormatters.uptimeText(seconds: diagnostics.uptimeSec))
                diagMetricCell(
                    title: "内存 RSS / Heap",
                    value: String(format: "%.1f / %.1f MB", diagnostics.rssMb, diagnostics.heapUsedMb)
                )
                diagMetricCell(
                    title: "SSE 客户端 / 活跃运行",
                    value: "\(diagnostics.sseClients) 连接 · \(diagnostics.activeRuns) 运行"
                )
            }

            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("代码摘要校验 (Boot vs Disk)")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textSecondary)
                    Spacer()
                    HubPillTag(
                        diagnostics.needsReload ? "待重载" : "摘要一致",
                        color: diagnostics.needsReload ? HubTheme.warn : HubTheme.ok
                    )
                }

                digestRow(label: "Boot", value: diagnostics.bootDigest)
                digestRow(label: "Disk", value: diagnostics.diskDigest)
            }
            .padding(10)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(HubTheme.surfaceElevated)
            )
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(HubTheme.border, lineWidth: 1)
                )
        )
    }

    private func diagMetricCell(title: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.system(size: 11))
                .foregroundStyle(HubTheme.textSecondary)
                .lineLimit(1)
            Text(value)
                .font(.system(size: 13, weight: .semibold, design: .monospaced).monospacedDigit())
                .foregroundStyle(HubTheme.textPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(HubTheme.surfaceElevated)
        )
    }

    private func digestRow(label: String, value: String) -> some View {
        let display = value.isEmpty ? "--" : String(value.prefix(16))
        return HStack(spacing: 8) {
            Text(label)
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(HubTheme.textTertiary)
                .frame(width: 36, alignment: .leading)
            Text(display)
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(HubTheme.textPrimary)
                .lineLimit(1)
            Spacer()
            if !value.isEmpty {
                Button {
                    onCopyDigest("\(label) Digest", value)
                } label: {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 11))
                        .foregroundStyle(HubTheme.accent)
                }
            }
        }
    }
}

// MARK: - Formatting Helpers

private enum RuntimeFormatters {
    static func percentText(_ pct: Double) -> String {
        let rounded = (pct * 10).rounded() / 10
        if abs(rounded.rounded() - rounded) < 0.05 {
            return String(format: "%.0f", rounded)
        }
        return String(format: "%.1f", rounded)
    }

    static func uptimeText(seconds: Int) -> String {
        let total = max(0, seconds)
        if total < 86_400 {
            return HubTheme.formatDuration(seconds: total)
        }
        let days = total / 86_400
        let hours = (total % 86_400) / 3_600
        let mins = (total % 3_600) / 60
        if hours == 0 && mins == 0 {
            return "\(days)天"
        }
        return "\(days)天 \(hours)h \(mins)m"
    }

    static func durationMsText(_ ms: Double) -> String {
        let sec = max(0, ms / 1000.0)
        if sec < 60 {
            return String(format: "%.1fs", sec)
        }
        return HubTheme.formatDuration(seconds: Int(sec.rounded()))
    }

    static func checkedAtLabel(_ isoString: String) -> String? {
        let trimmed = isoString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let isoFrac = ISO8601DateFormatter()
        isoFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = isoFrac.date(from: trimmed) {
            return HubTheme.clockTime(fromMs: d.timeIntervalSince1970 * 1000.0)
        }
        let isoStd = ISO8601DateFormatter()
        isoStd.formatOptions = [.withInternetDateTime]
        if let d = isoStd.date(from: trimmed) {
            return HubTheme.clockTime(fromMs: d.timeIntervalSince1970 * 1000.0)
        }
        return nil
    }

    static func statusColor(_ raw: String) -> Color {
        switch raw.lowercased() {
        case "healthy", "active", "online", "ready", "success":
            return HubTheme.ok
        case "info", "syncing":
            return HubTheme.accent
        case "low", "degraded", "stale", "pending", "throttled":
            return HubTheme.warn
        case "exhausted", "offline", "unhealthy", "timeout":
            return HubTheme.danger
        default:
            return HubTheme.statusToneColor(raw)
        }
    }
}
#endif
