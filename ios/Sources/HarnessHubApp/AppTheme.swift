#if os(iOS)
import SwiftUI
import UIKit

public enum HubAppearanceMode: String, CaseIterable, Identifiable, Codable, Sendable {
    case system = "system"
    case dark = "dark"
    case light = "light"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .system: return "跟随系统"
        case .dark: return "深色"
        case .light: return "浅色"
        }
    }

    public var preferredColorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .dark: return .dark
        case .light: return .light
        }
    }
}

public enum HubTheme {
    // Adaptive surfaces (Dark #090B10/#121622/#191E2D, Light #F5F4EF/#FFFFFF/#ECEAE3)
    public static let canvas = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.035, green: 0.043, blue: 0.063, alpha: 1)
            : UIColor(red: 0.961, green: 0.957, blue: 0.937, alpha: 1)
    })

    public static let surface = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.075, green: 0.090, blue: 0.133, alpha: 1)
            : UIColor.white
    })

    public static let surfaceElevated = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.106, green: 0.125, blue: 0.180, alpha: 1)
            : UIColor(red: 0.945, green: 0.941, blue: 0.922, alpha: 1)
    })

    public static let surfaceSubtle = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(white: 1.0, alpha: 0.055)
            : UIColor(white: 0.0, alpha: 0.045)
    })

    public static let border = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(white: 1.0, alpha: 0.09)
            : UIColor(white: 0.0, alpha: 0.09)
    })

    public static let codeBackground = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.051, green: 0.063, blue: 0.094, alpha: 1)
            : UIColor(red: 0.118, green: 0.133, blue: 0.169, alpha: 1)
    })

    public static let textPrimary = Color(UIColor.label)
    public static let textSecondary = Color(UIColor.secondaryLabel)
    public static let textTertiary = Color(UIColor.tertiaryLabel)

    public static let accent = Color(red: 0.22, green: 0.62, blue: 0.98)
    public static let ok = Color(red: 0.18, green: 0.78, blue: 0.49)
    public static let warn = Color(red: 0.96, green: 0.65, blue: 0.18)
    public static let danger = Color(red: 0.94, green: 0.32, blue: 0.34)

    public static func harnessColor(_ harness: String) -> Color {
        switch harness.lowercased() {
        case "codex": return Color(red: 0.36, green: 0.56, blue: 0.98)
        case "openclaw", "claw": return Color(red: 0.96, green: 0.58, blue: 0.18)
        case "copilot": return Color(red: 0.16, green: 0.78, blue: 0.56)
        case "antigravity", "agy": return Color(red: 0.66, green: 0.44, blue: 0.98)
        case "muse": return Color(red: 0.93, green: 0.38, blue: 0.68)
        case "claude", "claude-code", "claude-mac": return Color(red: 0.89, green: 0.47, blue: 0.34)
        case "gemini": return Color(red: 0.20, green: 0.69, blue: 0.98)
        case "azure": return Color(red: 0.18, green: 0.52, blue: 0.96)
        default: return accent
        }
    }

    public static func harnessTitle(_ harness: String) -> String {
        switch harness.lowercased() {
        case "codex": return "Codex"
        case "openclaw": return "OpenClaw"
        case "copilot": return "Copilot"
        case "antigravity": return "反重力"
        case "muse": return "Muse"
        case "claude", "claude-code": return "Claude (Win)"
        case "claude-mac": return "Claude (Mac)"
        case "gemini": return "Gemini 桌面"
        default: return harness
        }
    }

    public static func harnessShortTitle(_ harness: String) -> String {
        switch harness.lowercased() {
        case "codex": return "Codex"
        case "openclaw": return "Claw"
        case "copilot": return "Copilot"
        case "antigravity": return "反重力"
        case "muse": return "Muse"
        case "claude", "claude-code": return "Claude"
        case "claude-mac": return "Claude Mac"
        case "gemini": return "Gemini"
        default: return harness
        }
    }

    public static func harnessIcon(_ harness: String) -> String {
        switch harness.lowercased() {
        case "codex": return "terminal.fill"
        case "openclaw": return "cpu.fill"
        case "copilot": return "chevron.left.forwardslash.chevron.right"
        case "antigravity": return "sparkles.rectangle.stack.fill"
        case "muse": return "wand.and.stars"
        case "claude", "claude-code": return "desktopcomputer"
        case "claude-mac": return "laptopcomputer"
        case "gemini": return "sparkle"
        default: return "bolt.fill"
        }
    }

    public static func groupColor(_ name: String) -> Color {
        switch name.lowercased() {
        case "indigo": return Color(red: 0.39, green: 0.40, blue: 0.95)
        case "orange": return Color(red: 0.98, green: 0.52, blue: 0.18)
        case "emerald": return Color(red: 0.13, green: 0.77, blue: 0.53)
        case "purple": return Color(red: 0.66, green: 0.33, blue: 0.97)
        case "pink": return Color(red: 0.93, green: 0.28, blue: 0.60)
        case "sky": return Color(red: 0.14, green: 0.68, blue: 0.95)
        case "amber": return Color(red: 0.96, green: 0.69, blue: 0.15)
        case "rose": return Color(red: 0.95, green: 0.27, blue: 0.42)
        default: return accent
        }
    }

    public static func quotaColor(pct: Double?) -> Color {
        guard let pct else { return textSecondary }
        if pct < 20 { return danger }
        if pct < 50 { return warn }
        return ok
    }

    public static func statusToneColor(_ tone: String) -> Color {
        switch tone.lowercased() {
        case "ok", "passed", "completed", "resolved", "confirmed", "same": return ok
        case "warn", "warning", "partial", "observing", "awaiting_confirm", "awaiting_cutover", "waiting_input": return warn
        case "err", "error", "critical", "failed", "regressed", "diverged", "needs_escalation", "action_needed": return danger
        case "running", "working", "routing", "dispatching", "worker_running", "verifying": return accent
        default: return textSecondary
        }
    }

    public static func relativeTime(fromMs ms: Double?) -> String {
        guard let ms, ms > 0 else { return "" }
        let date = Date(timeIntervalSince1970: ms / 1000.0)
        let delta = Date().timeIntervalSince(date)
        if delta < 45 { return "刚刚" }
        if delta < 3600 { return "\(Int(delta / 60)) 分钟前" }
        if delta < 86400 { return "\(Int(delta / 3600)) 小时前" }
        let cal = Calendar.autoupdatingCurrent
        if cal.isDateInYesterday(date) { return "昨天" }
        if delta < 86400 * 7 { return "\(Int(delta / 86400)) 天前" }
        let comps = cal.dateComponents([.month, .day], from: date)
        let month = comps.month ?? 1
        let day = comps.day ?? 1
        return String(format: "%02d-%02d", month, day)
    }

    public static func clockTime(fromMs ms: Double?) -> String {
        guard let ms, ms > 0 else { return "" }
        let date = Date(timeIntervalSince1970: ms / 1000.0)
        let cal = Calendar.autoupdatingCurrent
        let comps = cal.dateComponents([.month, .day, .hour, .minute], from: date)
        let hour = comps.hour ?? 0
        let minute = comps.minute ?? 0
        if cal.isDateInToday(date) {
            return String(format: "%02d:%02d", hour, minute)
        }
        let month = comps.month ?? 1
        let day = comps.day ?? 1
        return String(format: "%02d-%02d %02d:%02d", month, day, hour, minute)
    }

    public static func formatDuration(seconds: Int) -> String {
        let s = max(0, seconds)
        if s < 60 { return "\(s)s" }
        if s < 3600 { return String(format: "%d:%02d", s / 60, s % 60) }
        let h = s / 3600
        let m = (s % 3600) / 60
        return "\(h)h \(m)m"
    }

    public static func formatTokens(_ count: Int?) -> String {
        guard let count, count > 0 else { return "--" }
        if count >= 1_000_000 { return String(format: "%.2fM", Double(count) / 1_000_000.0) }
        if count >= 1_000 { return String(format: "%.1fK", Double(count) / 1_000.0) }
        return "\(count)"
    }
}

public struct HubHarnessBadge: View {
    public let harness: String
    public var compact: Bool = true

    public init(_ harness: String, compact: Bool = true) {
        self.harness = harness
        self.compact = compact
    }

    public var body: some View {
        let color = HubTheme.harnessColor(harness)
        HStack(spacing: 4) {
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
            Text(compact ? HubTheme.harnessShortTitle(harness) : HubTheme.harnessTitle(harness))
                .font(.system(size: 11, weight: .semibold))
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(minWidth: 0)
        }
        .foregroundStyle(color)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(Capsule().fill(color.opacity(0.14)))
        .clipShape(Capsule())
    }
}

public struct HubPillTag: View {
    public let text: String
    public var color: Color = HubTheme.textSecondary
    public var icon: String? = nil

    public init(_ text: String, color: Color = HubTheme.textSecondary, icon: String? = nil) {
        self.text = text
        self.color = color
        self.icon = icon
    }

    public var body: some View {
        HStack(spacing: 4) {
            if let icon {
                Image(systemName: icon)
                    .font(.system(size: 10, weight: .semibold))
                    .fixedSize()
            }
            Text(text)
                .font(.system(size: 11, weight: .medium))
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(minWidth: 0)
        }
        .foregroundStyle(color)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(Capsule().fill(color.opacity(0.13)))
        .clipShape(Capsule())
    }
}

/// Width-clamping wrapping flow layout for badges and pills.
/// When a subview's unconstrained width exceeds `maxWidth`, re-measures and places it
/// with `ProposedViewSize(width: maxWidth, height: nil)` so text middle-truncates
/// strictly inside parent card borders on narrow iPhone / split-view widths.
public struct HubFlowLayout: Layout {
    public var horizontalSpacing: CGFloat
    public var verticalSpacing: CGFloat

    public init(horizontalSpacing: CGFloat = 6, verticalSpacing: CGFloat = 6) {
        self.horizontalSpacing = horizontalSpacing
        self.verticalSpacing = verticalSpacing
    }

    public init(spacing: CGFloat, lineSpacing: CGFloat = 6) {
        self.horizontalSpacing = spacing
        self.verticalSpacing = lineSpacing
    }

    private struct ItemFrame {
        var x: CGFloat
        var y: CGFloat
        var size: CGSize
    }

    private func computeArrangement(maxWidth: CGFloat, subviews: Subviews) -> (items: [ItemFrame], totalSize: CGSize) {
        let hasFiniteBound = maxWidth.isFinite && maxWidth > 0
        var items: [ItemFrame] = []
        items.reserveCapacity(subviews.count)

        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var rowHeight: CGFloat = 0
        var maxUsedWidth: CGFloat = 0

        for subview in subviews {
            let unconstrained = subview.sizeThatFits(.unspecified)
            let itemSize: CGSize
            if hasFiniteBound && unconstrained.width > maxWidth {
                let clamped = subview.sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
                itemSize = CGSize(width: max(0, min(clamped.width, maxWidth)), height: max(0, clamped.height))
            } else {
                itemSize = CGSize(
                    width: max(0, hasFiniteBound ? min(unconstrained.width, maxWidth) : unconstrained.width),
                    height: max(0, unconstrained.height)
                )
            }

            if hasFiniteBound && currentX > 0 && currentX + itemSize.width > maxWidth {
                currentX = 0
                currentY += rowHeight + verticalSpacing
                rowHeight = 0
            }

            items.append(ItemFrame(x: currentX, y: currentY, size: itemSize))
            rowHeight = max(rowHeight, itemSize.height)
            maxUsedWidth = max(maxUsedWidth, currentX + itemSize.width)
            currentX += itemSize.width + horizontalSpacing
        }

        let finalWidth = hasFiniteBound ? min(maxWidth, maxUsedWidth) : maxUsedWidth
        return (items, CGSize(width: finalWidth, height: currentY + rowHeight))
    }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let arranged = computeArrangement(maxWidth: maxWidth, subviews: subviews)
        if let proposedWidth = proposal.width, proposedWidth.isFinite, proposedWidth > 0 {
            return CGSize(width: proposedWidth, height: arranged.totalSize.height)
        }
        return arranged.totalSize
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let maxWidth = bounds.width > 0 ? bounds.width : (proposal.width ?? .infinity)
        let arranged = computeArrangement(maxWidth: maxWidth, subviews: subviews)
        for (index, subview) in subviews.enumerated() where index < arranged.items.count {
            let item = arranged.items[index]
            subview.place(
                at: CGPoint(x: bounds.minX + item.x, y: bounds.minY + item.y),
                proposal: ProposedViewSize(width: item.size.width, height: item.size.height)
            )
        }
    }
}

public struct HubToastBanner: View {
    public let message: String
    public var isError: Bool = false

    public init(message: String, isError: Bool = false) {
        self.message = message
        self.isError = isError
    }

    public var body: some View {
        HStack(spacing: 8) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(isError ? HubTheme.danger : HubTheme.ok)
            Text(message)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(HubTheme.textPrimary)
                .lineLimit(2)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(
            Capsule()
                .fill(HubTheme.surfaceElevated)
                .overlay(Capsule().stroke(HubTheme.border, lineWidth: 1))
                .shadow(color: Color.black.opacity(0.18), radius: 12, y: 4)
        )
    }
}

private struct HubOpenArtifactEnvironmentKey: EnvironmentKey {
    static let defaultValue: (@MainActor (HubArtifactPreviewRequest) -> Void)? = nil
}

public extension EnvironmentValues {
    var hubOpenArtifact: (@MainActor (HubArtifactPreviewRequest) -> Void)? {
        get { self[HubOpenArtifactEnvironmentKey.self] }
        set { self[HubOpenArtifactEnvironmentKey.self] = newValue }
    }
}
#endif

