#if os(iOS)
import AVFoundation
import AVKit
import Combine
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
import PDFKit
import QuickLook
import SwiftUI
import UIKit

// MARK: - 1. WorkspaceGitDiffSheet

private struct DiffAnnotationEditorTarget: Identifiable {
    let id = UUID()
    let existingId: String?
    let file: String
    let line: Int?
    let side: String
    let code: String
    let initialComment: String
}

public struct WorkspaceGitDiffSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    public let cwd: String

    @Environment(\.dismiss) private var dismiss

    @State private var activeCwd: String = ""
    @State private var payload: HubWorkspaceDiffPayload? = nil
    @State private var parsedFiles: [DiffFileEntry] = []
    @State private var lazyFileEntries: [String: DiffFileEntry] = [:]
    @State private var selectedFilePath: String = ""
    @State private var isLoading: Bool = false
    @State private var isLoadingSelectedFile: Bool = false
    @State private var errorMessage: String? = nil
    @State private var editorTarget: DiffAnnotationEditorTarget? = nil

    public init(coordinator: AppCoordinator, cwd: String) {
        self.coordinator = coordinator
        self.cwd = cwd
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if let payload {
                            headerCard(payload)

                            if !payload.isGitRepo {
                                emptyStateCard(
                                    icon: "folder.badge.questionmark",
                                    title: "当前目录不是 Git 仓库",
                                    subtitle: activeCwd
                                )
                            } else if payload.files.isEmpty && parsedFiles.isEmpty {
                                emptyStateCard(
                                    icon: "checkmark.circle",
                                    title: "工作区干净，暂无未提交改动",
                                    subtitle: payload.branch.isEmpty ? activeCwd : "分支 \(payload.branch)"
                                )
                            } else {
                                fileSelectorBar(payload)
                                activeFileDiffSection(payload)
                            }
                        } else if isLoading {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("正在读取工作区 Git Diff…")
                                    .font(.system(size: 13.5))
                                    .foregroundStyle(HubTheme.textSecondary)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(16)
                            .background(diffCardBackground)
                        } else if let err = errorMessage {
                            VStack(alignment: .leading, spacing: 10) {
                                Label("无法读取工作区 Diff", systemImage: "exclamationmark.triangle.fill")
                                    .font(.system(size: 14, weight: .bold))
                                    .foregroundStyle(HubTheme.danger)
                                Text(err)
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(HubTheme.textSecondary)
                                Button("重试") {
                                    Task { await loadWorkspaceDiff(forCwd: activeCwd, file: "") }
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(HubTheme.accent)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(14)
                            .background(diffCardBackground)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                }

                if !coordinator.diffAnnotations.isEmpty {
                    stickyAnnotationsBar
                }
            }
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle("工作区 Diff")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await loadWorkspaceDiff(forCwd: activeCwd.isEmpty ? cwd : activeCwd, file: "") }
                    } label: {
                        if isLoading {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 14, weight: .semibold))
                        }
                    }
                    .disabled(isLoading)
                    .accessibilityLabel("刷新 Diff")
                }
            }
            .task {
                activeCwd = cwd
                coordinator.syncDiffAnnotationsCwd(cwd)
                await loadWorkspaceDiff(forCwd: cwd, file: "")
            }
            .sheet(item: $editorTarget) { target in
                DiffAnnotationEditorSheet(coordinator: coordinator, target: target)
            }
        }
    }

    private func headerCard(_ payload: HubWorkspaceDiffPayload) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                HubPillTag(
                    "⎇ \(payload.branch.isEmpty ? "HEAD" : payload.branch)",
                    color: HubTheme.accent
                )
                if payload.ahead > 0 {
                    HubPillTag("↑\(payload.ahead)", color: HubTheme.ok)
                }
                if payload.behind > 0 {
                    HubPillTag("↓\(payload.behind)", color: HubTheme.warn)
                }
                HubPillTag("\(max(payload.totalFiles, payload.files.count)) 个文件", color: HubTheme.textSecondary, icon: "doc.text")
                Spacer()
                if payload.clean {
                    HubPillTag("Clean", color: HubTheme.ok)
                }
            }

            Text(activeCwd.isEmpty ? payload.cwd : activeCwd)
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(HubTheme.textSecondary)
                .lineLimit(2)

            if payload.worktrees.count > 1 {
                VStack(alignment: .leading, spacing: 5) {
                    Text("Worktrees (\(payload.worktrees.count))")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(HubTheme.textTertiary)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(payload.worktrees, id: \.self) { wt in
                                let isCurrent = wt == activeCwd || (activeCwd == cwd && wt == payload.repoRoot)
                                let label = URL(fileURLWithPath: wt).lastPathComponent
                                Button {
                                    activeCwd = wt
                                    coordinator.syncDiffAnnotationsCwd(wt)
                                    lazyFileEntries = [:]
                                    selectedFilePath = ""
                                    Task { await loadWorkspaceDiff(forCwd: wt, file: "") }
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: "arrow.triangle.branch")
                                            .font(.system(size: 10))
                                        Text(label.isEmpty ? wt : label)
                                            .font(.system(size: 11.5, weight: isCurrent ? .bold : .medium, design: .monospaced))
                                    }
                                    .foregroundStyle(isCurrent ? Color.white : HubTheme.textPrimary)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(
                                        Capsule()
                                            .fill(isCurrent ? HubTheme.accent : HubTheme.surfaceElevated)
                                            .overlay(Capsule().stroke(isCurrent ? Color.clear : HubTheme.border, lineWidth: 0.7))
                                    )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }

            if payload.truncated {
                HStack(spacing: 6) {
                    Image(systemName: "scissors")
                        .font(.system(size: 11.5))
                        .foregroundStyle(HubTheme.warn)
                    Text("全量差异过大已截断，点击上方具体文件将按需加载该文件完整 Diff。")
                        .font(.system(size: 11.5))
                        .foregroundStyle(HubTheme.warn)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(HubTheme.warn.opacity(0.12))
                )
            }
        }
        .padding(12)
        .background(diffCardBackground)
    }

    private func fileSelectorBar(_ payload: HubWorkspaceDiffPayload) -> some View {
        let summaries: [HubDiffFileSummary] = payload.files.isEmpty
            ? parsedFiles.map { HubDiffFileSummary(path: $0.path, status: $0.isDeleted ? "D" : "M", additions: $0.additions, deletions: $0.deletions) }
            : payload.files

        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(summaries) { file in
                    let isSelected = selectedFilePath == file.path
                    let annCount = coordinator.diffAnnotations.filter { $0.file == file.path }.count
                    let statusColor = diffStatusColor(file.status)
                    let fileName = (file.path as NSString).lastPathComponent

                    Button {
                        selectFile(file.path)
                    } label: {
                        HStack(spacing: 6) {
                            Text(file.status.isEmpty ? "M" : file.status)
                                .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                .foregroundStyle(isSelected ? Color.white : statusColor)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 2)
                                .background(
                                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                                        .fill(isSelected ? Color.white.opacity(0.22) : statusColor.opacity(0.16))
                                )

                            Text(fileName.isEmpty ? file.path : fileName)
                                .font(.system(size: 12, weight: isSelected ? .bold : .medium, design: .monospaced))
                                .foregroundStyle(isSelected ? Color.white : HubTheme.textPrimary)
                                .lineLimit(1)

                            if file.additions > 0 {
                                Text("+\(file.additions)")
                                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(isSelected ? Color.white.opacity(0.9) : HubTheme.ok)
                            }
                            if file.deletions > 0 {
                                Text("-\(file.deletions)")
                                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(isSelected ? Color.white.opacity(0.9) : HubTheme.danger)
                            }
                            if annCount > 0 {
                                Text("\(annCount)")
                                    .font(.system(size: 10, weight: .bold, design: .rounded))
                                    .foregroundStyle(Color.white)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1.5)
                                    .background(Capsule().fill(HubTheme.warn))
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(isSelected ? HubTheme.accent : HubTheme.surface)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .stroke(isSelected ? Color.clear : HubTheme.border, lineWidth: 0.8)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 2)
        }
    }

    @ViewBuilder
    private func activeFileDiffSection(_ payload: HubWorkspaceDiffPayload) -> some View {
        let currentPath = selectedFilePath.isEmpty
            ? (payload.files.first?.path ?? parsedFiles.first?.path ?? "")
            : selectedFilePath
        let entry = resolveFileEntry(for: currentPath)

        VStack(alignment: .leading, spacing: 0) {
            // File header bar
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(currentPath.isEmpty ? "Diff" : currentPath)
                        .font(.system(size: 12.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(HubTheme.textPrimary)
                        .lineLimit(2)
                    if let entry {
                        HStack(spacing: 6) {
                            Text("+\(entry.additions)")
                                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                .foregroundStyle(HubTheme.ok)
                            Text("-\(entry.deletions)")
                                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                .foregroundStyle(HubTheme.danger)
                            if entry.isBinary {
                                HubPillTag("二进制", color: HubTheme.textSecondary)
                            }
                            if entry.isRenamed {
                                HubPillTag("重命名", color: HubTheme.accent)
                            }
                            if entry.isDeleted {
                                HubPillTag("已删除", color: HubTheme.danger)
                            }
                        }
                    }
                }
                Spacer(minLength: 6)
                Button {
                    openAnnotationEditor(file: currentPath, line: nil, side: "", code: "")
                } label: {
                    Label("文件批注", systemImage: "plus.bubble")
                        .font(.system(size: 11.5, weight: .semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .tint(HubTheme.accent)
                .disabled(currentPath.isEmpty)
            }
            .padding(11)
            .background(HubTheme.surfaceElevated)

            // File-level annotations (line == nil)
            let fileAnns = coordinator.diffAnnotations.filter { $0.file == currentPath && $0.line == nil }
            if !fileAnns.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(fileAnns) { ann in
                        inlineAnnotationCard(ann)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(HubTheme.warn.opacity(0.08))
            }

            Divider().overlay(HubTheme.border)

            if isLoadingSelectedFile {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在按需加载该文件完整 Diff…")
                        .font(.system(size: 12.5))
                        .foregroundStyle(HubTheme.textSecondary)
                }
                .padding(16)
            } else if let entry, !entry.lines.isEmpty {
                Text("提示：点击任意代码行即可添加逐行修改批注或引用到对话，左右滑动查看长行。")
                    .font(.system(size: 11))
                    .foregroundStyle(HubTheme.textTertiary)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(HubTheme.surfaceSubtle)

                Divider().overlay(HubTheme.border)

                // TRUE horizontally scrollable dual-gutter diff viewer
                ScrollView(.horizontal, showsIndicators: true) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(entry.lines) { line in
                            diffLineRow(file: entry.path, line: line)
                            let lineAnns = annotations(forFile: entry.path, line: line)
                            if !lineAnns.isEmpty {
                                VStack(alignment: .leading, spacing: 6) {
                                    ForEach(lineAnns) { ann in
                                        inlineAnnotationCard(ann)
                                            .frame(maxWidth: 340, alignment: .leading)
                                    }
                                }
                                .padding(.leading, 18)
                                .padding(.vertical, 6)
                                .padding(.trailing, 10)
                            }
                        }
                    }
                    .frame(minWidth: 340, alignment: .leading)
                }
            } else if let entry, entry.isBinary {
                Text("二进制文件差异不支持逐行展示，可使用上方「+ 文件批注」说明需求。")
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.textSecondary)
                    .padding(14)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    Text("该文件暂未包含行级 Diff 内容。")
                        .font(.system(size: 12.5))
                        .foregroundStyle(HubTheme.textSecondary)
                    if !currentPath.isEmpty {
                        Button("按需拉取此文件 Diff") {
                            Task { await loadSingleFileDiff(path: currentPath) }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .tint(HubTheme.accent)
                    }
                }
                .padding(14)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .stroke(HubTheme.border, lineWidth: 0.8)
        )
        .background(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .fill(HubTheme.surface)
        )
    }

    private func diffLineRow(file: String, line: DiffLineItem) -> some View {
        let hasAnnotation = !annotations(forFile: file, line: line).isEmpty
        let rowBg = diffRowBackground(line.kind, highlighted: hasAnnotation)
        let gutterBg = diffGutterBackground(line.kind)
        let sigil: String = {
            switch line.kind {
            case .added: return "+"
            case .removed: return "-"
            case .hunkHeader: return "@"
            case .context, .meta: return " "
            }
        }()
        let sigilColor: Color = {
            switch line.kind {
            case .added: return HubTheme.ok
            case .removed: return HubTheme.danger
            case .hunkHeader: return HubTheme.accent
            case .context, .meta: return HubTheme.textTertiary
            }
        }()
        let codeTextColor: Color = {
            switch line.kind {
            case .hunkHeader: return HubTheme.accent
            case .meta: return HubTheme.textTertiary
            default: return HubTheme.textPrimary
            }
        }()

        let rowContent = HStack(alignment: .top, spacing: 0) {
            Text(line.oldLineNumber.map(String.init) ?? "")
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(HubTheme.textTertiary)
                .frame(width: 42, alignment: .trailing)
                .padding(.trailing, 5)
                .padding(.vertical, 3.5)
                .background(gutterBg)

            Rectangle()
                .fill(HubTheme.border)
                .frame(width: 0.6)

            Text(line.newLineNumber.map(String.init) ?? "")
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(HubTheme.textTertiary)
                .frame(width: 42, alignment: .trailing)
                .padding(.trailing, 5)
                .padding(.vertical, 3.5)
                .background(gutterBg)

            Rectangle()
                .fill(HubTheme.border)
                .frame(width: 0.6)

            Text(sigil)
                .font(.system(size: 12, weight: .bold, design: .monospaced))
                .foregroundStyle(sigilColor)
                .frame(width: 18, alignment: .center)
                .padding(.vertical, 3)

            Text(line.codeContent.isEmpty ? " " : line.codeContent)
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(codeTextColor)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.vertical, 3)
                .padding(.trailing, 14)

            if hasAnnotation {
                Image(systemName: "text.bubble.fill")
                    .font(.system(size: 10.5))
                    .foregroundStyle(HubTheme.warn)
                    .padding(.vertical, 4)
                    .padding(.trailing, 10)
            }

            Spacer(minLength: 0)
        }
        .background(rowBg)

        return Group {
            if line.isAnnotatable {
                Button {
                    openAnnotationEditor(
                        file: file,
                        line: line.annotationLineNumber,
                        side: line.annotationSide,
                        code: line.codeContent
                    )
                } label: {
                    rowContent
                }
                .buttonStyle(.plain)
            } else {
                rowContent
            }
        }
    }

    private func inlineAnnotationCard(_ ann: DiffAnnotation) -> some View {
        HStack(alignment: .top, spacing: 8) {
            RoundedRectangle(cornerRadius: 1.5)
                .fill(HubTheme.warn)
                .frame(width: 3)

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(ann.line.map { "L\($0) 批注" } ?? "文件批注")
                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                        .foregroundStyle(HubTheme.warn)
                    Spacer()
                    Button {
                        editorTarget = DiffAnnotationEditorTarget(
                            existingId: ann.id,
                            file: ann.file,
                            line: ann.line,
                            side: ann.side,
                            code: ann.code,
                            initialComment: ann.comment
                        )
                    } label: {
                        Image(systemName: "pencil")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(HubTheme.accent)
                    }
                    .buttonStyle(.plain)

                    Button {
                        coordinator.removeDiffAnnotation(id: ann.id)
                    } label: {
                        Image(systemName: "trash")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(HubTheme.danger)
                    }
                    .buttonStyle(.plain)
                }

                Text(ann.comment)
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(9)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(HubTheme.surfaceElevated)
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .stroke(HubTheme.warn.opacity(0.42), lineWidth: 0.9)
                )
        )
    }

    private var stickyAnnotationsBar: some View {
        VStack(spacing: 0) {
            Divider().overlay(HubTheme.border)
            HStack(spacing: 8) {
                HubPillTag("\(coordinator.diffAnnotations.count) 条批注", color: HubTheme.warn, icon: "text.bubble.fill")

                Button("清空") {
                    coordinator.diffAnnotations = []
                    coordinator.triggerHaptic(.light)
                }
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(HubTheme.danger)

                Spacer()

                Button("填入输入框") {
                    Task {
                        await coordinator.dispatchDiffAnnotations(
                            cwd: activeCwd.isEmpty ? cwd : activeCwd,
                            branch: payload?.branch ?? "",
                            sendImmediately: false
                        )
                        dismiss()
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(HubTheme.accent)

                Button("打包发送给 Agent") {
                    Task {
                        await coordinator.dispatchDiffAnnotations(
                            cwd: activeCwd.isEmpty ? cwd : activeCwd,
                            branch: payload?.branch ?? "",
                            sendImmediately: true
                        )
                        dismiss()
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(HubTheme.accent)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(HubTheme.surface)
        }
    }

    private func annotations(forFile file: String, line: DiffLineItem) -> [DiffAnnotation] {
        guard line.isAnnotatable, let targetLine = line.annotationLineNumber else { return [] }
        return coordinator.diffAnnotations.filter { ann in
            ann.file == file && ann.line == targetLine && (ann.side.isEmpty || ann.side == line.annotationSide)
        }
    }

    private func openAnnotationEditor(file: String, line: Int?, side: String, code: String) {
        let existing = coordinator.diffAnnotations.first { ann in
            ann.file == file && ann.line == line && ann.side == side
        }
        editorTarget = DiffAnnotationEditorTarget(
            existingId: existing?.id,
            file: file,
            line: line,
            side: side,
            code: code,
            initialComment: existing?.comment ?? ""
        )
    }

    private func resolveFileEntry(for path: String) -> DiffFileEntry? {
        guard !path.isEmpty else { return parsedFiles.first }
        if let cached = lazyFileEntries[path] {
            return cached
        }
        if let exact = parsedFiles.first(where: { $0.path == path }) {
            return exact
        }
        return parsedFiles.first(where: { $0.path.hasSuffix("/\(path)") || path.hasSuffix("/\($0.path)") })
    }

    private func selectFile(_ path: String) {
        selectedFilePath = path
        coordinator.triggerHaptic(.light)
        let existing = resolveFileEntry(for: path)
        let needsLazy =
            existing == nil ||
            (existing?.lines.isEmpty == true && existing?.isBinary == false) ||
            (payload?.truncated == true && lazyFileEntries[path] == nil)
        if needsLazy {
            Task { await loadSingleFileDiff(path: path) }
        }
    }

    private func loadWorkspaceDiff(forCwd targetCwd: String, file: String) async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            let res = try await coordinator.apiClient.fetchWorkspaceDiff(
                endpoint: coordinator.activeEndpoint,
                cwd: targetCwd,
                file: file
            )
            payload = res
            parsedFiles = UnifiedDiffParser.parse(res.diff)
            if selectedFilePath.isEmpty || !res.files.contains(where: { $0.path == selectedFilePath }) {
                selectedFilePath = res.files.first?.path ?? parsedFiles.first?.path ?? ""
            }
            if !selectedFilePath.isEmpty, resolveFileEntry(for: selectedFilePath) == nil, res.truncated {
                await loadSingleFileDiff(path: selectedFilePath)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func loadSingleFileDiff(path: String) async {
        guard !path.isEmpty else { return }
        isLoadingSelectedFile = true
        defer { isLoadingSelectedFile = false }
        do {
            let res = try await coordinator.apiClient.fetchWorkspaceDiff(
                endpoint: coordinator.activeEndpoint,
                cwd: activeCwd.isEmpty ? cwd : activeCwd,
                file: path
            )
            let entries = UnifiedDiffParser.parse(res.diff)
            if let matched = entries.first(where: { $0.path == path }) ?? entries.first {
                lazyFileEntries[path] = matched
            }
        } catch {
            coordinator.showToast("加载文件 Diff 失败：\(error.localizedDescription)", isError: true)
        }
    }

    private func diffStatusColor(_ status: String) -> Color {
        switch status.uppercased() {
        case "A", "??", "?": return HubTheme.ok
        case "D": return HubTheme.danger
        case "R": return HubTheme.accent
        default: return HubTheme.warn
        }
    }

    private func diffRowBackground(_ kind: DiffLineKind, highlighted: Bool) -> Color {
        if highlighted { return HubTheme.warn.opacity(0.18) }
        switch kind {
        case .added: return HubTheme.ok.opacity(0.15)
        case .removed: return HubTheme.danger.opacity(0.15)
        case .hunkHeader: return HubTheme.accent.opacity(0.13)
        case .meta: return HubTheme.surfaceSubtle
        case .context: return Color.clear
        }
    }

    private func diffGutterBackground(_ kind: DiffLineKind) -> Color {
        switch kind {
        case .added: return HubTheme.ok.opacity(0.22)
        case .removed: return HubTheme.danger.opacity(0.22)
        case .hunkHeader: return HubTheme.accent.opacity(0.18)
        default: return HubTheme.surfaceSubtle
        }
    }

    private var diffCardBackground: some View {
        RoundedRectangle(cornerRadius: 13, style: .continuous)
            .fill(HubTheme.surface)
            .overlay(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .stroke(HubTheme.border, lineWidth: 0.8)
            )
    }

    private func emptyStateCard(icon: String, title: String, subtitle: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 28))
                .foregroundStyle(HubTheme.textTertiary)
            Text(title)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(HubTheme.textPrimary)
            if !subtitle.isEmpty {
                Text(subtitle)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(HubTheme.textSecondary)
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 32)
        .padding(.horizontal, 16)
        .background(diffCardBackground)
    }
}

private struct DiffAnnotationEditorSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    let target: DiffAnnotationEditorTarget

    @Environment(\.dismiss) private var dismiss
    @State private var commentText: String = ""

    var body: some View {
        NavigationStack {
            Form {
                Section("定位锚点") {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Text(target.file)
                                .font(.system(size: 12.5, weight: .bold, design: .monospaced))
                                .foregroundStyle(HubTheme.textPrimary)
                            Spacer()
                            HubPillTag(
                                target.line.map { "L\($0)" } ?? "文件批注",
                                color: HubTheme.accent
                            )
                        }
                        if !target.code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                Text(target.code)
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(Color.white.opacity(0.92))
                                    .padding(8)
                            }
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(HubTheme.codeBackground)
                            )
                        }
                    }
                    .padding(.vertical, 2)
                }

                Section("批注 / 修改要求") {
                    TextEditor(text: $commentText)
                        .frame(minHeight: 96)
                }

                Section {
                    if !target.code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button {
                            let quote = QuoteReplyItem.fromDiffLine(
                                file: target.file,
                                line: target.line,
                                code: target.code,
                                side: target.side
                            )
                            coordinator.sessionQuotes.append(quote)
                            coordinator.persistSessionDraftDebounced()
                            coordinator.triggerHaptic(.light)
                            coordinator.showToast("已引用该 Diff 行到会话输入框")
                            dismiss()
                        } label: {
                            Label("直接引用此代码行到会话输入框", systemImage: "quote.bubble")
                        }
                    }

                    if let existingId = target.existingId {
                        Button(role: .destructive) {
                            coordinator.removeDiffAnnotation(id: existingId)
                            dismiss()
                        } label: {
                            Label("删除此批注", systemImage: "trash")
                        }
                    }
                }
            }
            .navigationTitle(target.existingId == nil ? "添加 Diff 批注" : "编辑 Diff 批注")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let clean = commentText.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !clean.isEmpty else { return }
                        let ann = DiffAnnotation(
                            id: target.existingId ?? UUID().uuidString,
                            file: target.file,
                            line: target.line,
                            side: target.side,
                            code: target.code,
                            comment: clean
                        )
                        coordinator.upsertDiffAnnotation(ann)
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(commentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear {
                commentText = target.initialComment
            }
        }
    }
}

// MARK: - 2. CrossHarnessSheetView

private let fallbackMuseModes: [(id: String, label: String)] = [
    ("chat", "Chat 深度联网研究"),
    ("artifact", "Artifact 交互式看板"),
    ("scheduled_dashboard", "Scheduled 自动更新看板"),
]

private let openClawThinkingLevels = ["low", "medium", "high", "xhigh", "off"]

public struct CrossHarnessSheetView: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss

    @State private var targetHarness: String = "codex"
    @State private var selectedModel: String = ""
    @State private var selectedEffort: String = ""
    @State private var selectedPermission: String = ""
    @State private var selectedAgentId: String = ""
    @State private var selectedMuseMode: String = ""

    // Handoff state
    @State private var contextMode: String = "summary"
    @State private var recentTurns: Int = 8
    @State private var includeDiff: Bool = false
    @State private var handoffNote: String = ""
    @State private var isPreviewExpanded: Bool = false
    @State private var isLoadingPreview: Bool = false
    @State private var previewData: HubHandoffPreview? = nil
    @State private var editableTitle: String = ""
    @State private var editablePrompt: String = ""
    @State private var didManuallyEditPrompt: Bool = false
    @State private var isExecutingHandoff: Bool = false
    @State private var handoffError: String? = nil

    // Relay state
    @State private var relayIncludeContext: Bool = true
    @State private var relayPrompt: String = ""
    @State private var relayPromptSent: String = ""
    @State private var relayResult: HubRelayResult? = nil
    @State private var relaySourceSession: HubSessionSummary? = nil
    @State private var relayEndpoint: HubEndpoint? = nil
    @State private var answeredRelayRequestId: String? = nil
    @State private var relayError: String? = nil
    @State private var relayElapsedSeconds: Int = 0
    @State private var relayWorkTask: Task<Void, Never>? = nil
    @State private var relayTimerTask: Task<Void, Never>? = nil

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    private var sourceSession: HubSessionSummary? {
        coordinator.activeDetail?.session
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Picker("协作模式", selection: $coordinator.crossHarnessInitialTab) {
                        Text("交接给其他引擎").tag(0)
                        Text("跨端提问并带回").tag(1)
                    }
                    .pickerStyle(.segmented)

                    if coordinator.crossHarnessInitialTab == 0 {
                        handoffTabContent
                    } else {
                        relayTabContent
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle("跨端协作")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        cancelRelayTasks()
                        dismiss()
                    }
                }
            }
            .onAppear {
                relaySourceSession = sourceSession
                relayEndpoint = coordinator.activeEndpoint
                initializeDefaultTarget()
                if coordinator.crossHarnessInitialTab == 1 { restoreRelay() }
            }
            .onChange(of: coordinator.crossHarnessInitialTab) { _, tab in
                if tab == 1 && relayResult == nil && !isRelayInFlight { restoreRelay() }
            }
            .onChange(of: coordinator.activeEndpoint) { _, _ in dismiss() }
            .onChange(of: coordinator.authenticated) { _, authenticated in
                if !authenticated { dismiss() }
            }
            .onDisappear {
                relayEndpoint = nil
                cancelRelayTasks()
            }
        }
    }

    // MARK: - Shared Target Selector & Options

    private var targetHarnesses: [String] {
        let builtIn = HubHarnessDescriptor.allHarnessIds
        let extra = coordinator.capabilities.values
            .filter { $0.online && !builtIn.contains($0.id) }
            .map(\.id)
            .sorted()
        return builtIn + extra
    }

    private func initializeDefaultTarget() {
        let sourceHarness = relaySourceSession?.harness
        targetHarness = targetHarnesses.first { $0 != sourceHarness && isHarnessOnline($0) }
            ?? targetHarnesses.first { $0 != sourceHarness } ?? "codex"
        resetTargetOptions(for: targetHarness)
    }

    private func restoreRelay() {
        guard let stored = coordinator.resumableRelay(from: relaySourceSession) else { return }
        targetHarness = stored.result.harness
        resetTargetOptions(for: targetHarness)
        relayPrompt = stored.prompt
        relayPromptSent = stored.prompt
        relayResult = stored.result
        startContinueWait(runId: stored.result.runId, waitForReply: false)
    }

    private func resetTargetOptions(for harness: String) {
        selectedModel = ""
        selectedEffort = ""
        selectedPermission = ""
        selectedMuseMode = ""
        editableTitle = ""
        editablePrompt = ""
        didManuallyEditPrompt = false
        if harness == "openclaw" {
            let agents = availableOpenClawAgents
            selectedAgentId = agents.first(where: { $0.id == "main" })?.id ?? agents.first?.id ?? "main"
        } else {
            selectedAgentId = ""
        }
    }

    private var availableOpenClawAgents: [HubOpenClawAgent] {
        if !coordinator.openclawAgents.isEmpty {
            return coordinator.openclawAgents
        }
        return [HubOpenClawAgent(id: "main", name: "main 主助手")]
    }

    private func descriptor(for harness: String) -> HubHarnessDescriptor {
        coordinator.capabilities[harness] ?? HubHarnessDescriptor.defaultDescriptor(for: harness)
    }

    private func isHarnessOnline(_ harness: String) -> Bool {
        if let cap = coordinator.capabilities[harness] {
            return cap.online
        }
        if let online = coordinator.assistantState.harnessOnline[harness] {
            return online
        }
        return true
    }

    private func models(for harness: String) -> [HubModelOption] {
        coordinator.resolvedModelOptions(for: harness)
    }

    private func efforts(for harness: String) -> [String] {
        if harness == "openclaw" {
            return openClawThinkingLevels
        }
        let modelList = models(for: harness)
        if !selectedModel.isEmpty, let matched = modelList.first(where: { $0.id == selectedModel }), !matched.efforts.isEmpty {
            return matched.efforts
        }
        let desc = descriptor(for: harness)
        if !desc.efforts.isEmpty {
            return desc.efforts
        }
        switch harness {
        case "codex", "copilot", "antigravity", "claude", "claude-mac":
            return ["low", "medium", "high", "max"]
        default:
            return []
        }
    }

    private func permissions(for harness: String) -> [String] {
        let desc = descriptor(for: harness)
        if !desc.permissions.isEmpty {
            return desc.permissions
        }
        return HubHarnessDescriptor.defaultPermissions(for: harness)
    }

    private var engineSelectorGrid: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("选择目标引擎")
                .font(.system(size: 12.5, weight: .bold))
                .foregroundStyle(HubTheme.textPrimary)

            let cols = [
                GridItem(.flexible(), spacing: 8),
                GridItem(.flexible(), spacing: 8),
                GridItem(.flexible(), spacing: 8),
                GridItem(.flexible(), spacing: 8),
            ]
            LazyVGrid(columns: cols, spacing: 8) {
                ForEach(targetHarnesses, id: \.self) { harness in
                    let isSelected = targetHarness == harness
                    let online = isHarnessOnline(harness)
                    let tint = HubTheme.harnessColor(harness)
                    Button {
                        guard targetHarness != harness else { return }
                        targetHarness = harness
                        resetTargetOptions(for: harness)
                        previewData = nil
                        coordinator.triggerHaptic(.light)
                    } label: {
                        VStack(spacing: 5) {
                            HStack(spacing: 4) {
                                Image(systemName: HubTheme.harnessIcon(harness))
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(isSelected ? Color.white : tint)
                                Circle()
                                    .fill(online ? HubTheme.ok : HubTheme.danger)
                                    .frame(width: 6, height: 6)
                            }
                            Text(HubTheme.harnessShortTitle(harness))
                                .font(.system(size: 11.5, weight: isSelected ? .bold : .medium))
                                .foregroundStyle(isSelected ? Color.white : HubTheme.textPrimary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 9)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(isSelected ? tint : HubTheme.surfaceElevated)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .stroke(isSelected ? Color.clear : HubTheme.border, lineWidth: 0.8)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(descriptor(for: harness).label)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                    .accessibilityIdentifier("cross-harness-target-\(harness)")
                }
            }
        }
        .padding(12)
        .background(crossCardBackground)
    }

    private var targetOptionsCard: some View {
        let modelList = models(for: targetHarness)
        let effortList = efforts(for: targetHarness)
        let permList = permissions(for: targetHarness)
        let desc = descriptor(for: targetHarness)
        let museModeItems: [(id: String, label: String)] = desc.modes.isEmpty
            ? fallbackMuseModes
            : desc.modes.map { m in
                (id: m, label: fallbackMuseModes.first(where: { $0.id == m })?.label ?? m)
            }

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("目标参数配置")
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
                    .layoutPriority(1)
                Spacer(minLength: 6)
                HubHarnessBadge(targetHarness, compact: false)
            }

            if targetHarness == "openclaw" {
                let currentAgentLabel: String = {
                    if let matched = availableOpenClawAgents.first(where: { $0.id == selectedAgentId }) {
                        return matched.name == matched.id ? matched.id : "\(matched.name) (\(matched.id))"
                    }
                    return selectedAgentId.isEmpty ? "main" : selectedAgentId
                }()
                optionMenuRow(title: "OpenClaw Agent", selectedText: currentAgentLabel) {
                    ForEach(availableOpenClawAgents) { ag in
                        let label = ag.name == ag.id ? ag.id : "\(ag.name) (\(ag.id))"
                        Button {
                            selectedAgentId = ag.id
                        } label: {
                            if selectedAgentId == ag.id {
                                Label(label, systemImage: "checkmark")
                            } else {
                                Text(label)
                            }
                        }
                    }
                }
            }

            if targetHarness == "muse" {
                let currentMuseLabel = museModeItems.first(where: { $0.id == selectedMuseMode })?.label
                    ?? (selectedMuseMode.isEmpty ? "默认 (chat)" : selectedMuseMode)
                optionMenuRow(title: "Muse 任务形态", selectedText: currentMuseLabel) {
                    Button {
                        selectedMuseMode = ""
                    } label: {
                        if selectedMuseMode.isEmpty {
                            Label("默认 (chat)", systemImage: "checkmark")
                        } else {
                            Text("默认 (chat)")
                        }
                    }
                    ForEach(museModeItems, id: \.id) { item in
                        Button {
                            selectedMuseMode = item.id
                        } label: {
                            if selectedMuseMode == item.id {
                                Label(item.label, systemImage: "checkmark")
                            } else {
                                Text(item.label)
                            }
                        }
                    }
                }
            }

            if !modelList.isEmpty {
                let defaultModelLabel = desc.defaultModel.isEmpty
                    ? "默认"
                    : "默认 (\(HubTheme.cleanModelDisplayLabel(desc.defaultModel, options: modelList)))"
                let currentModelLabel = selectedModel.isEmpty
                    ? defaultModelLabel
                    : HubTheme.cleanModelDisplayLabel(selectedModel, options: modelList)
                optionMenuRow(
                    title: targetHarness == "openclaw" ? "覆盖模型" : "目标模型",
                    selectedText: currentModelLabel
                ) {
                    Button {
                        selectedModel = ""
                    } label: {
                        if selectedModel.isEmpty {
                            Label(defaultModelLabel, systemImage: "checkmark")
                        } else {
                            Text(defaultModelLabel)
                        }
                    }
                    ForEach(modelList) { m in
                        let cleanLabel = HubTheme.cleanModelDisplayLabel(m.id, options: [m])
                        let suffix = m.quotaText.isEmpty ? "" : " · \(m.quotaText)"
                        Button {
                            selectedModel = m.id
                        } label: {
                            if selectedModel == m.id {
                                Label("\(cleanLabel)\(suffix)", systemImage: "checkmark")
                            } else {
                                Text("\(cleanLabel)\(suffix)")
                            }
                        }
                    }
                }
                .onChange(of: selectedModel) { _, _ in
                    if !selectedEffort.isEmpty && !efforts(for: targetHarness).contains(selectedEffort) {
                        selectedEffort = ""
                    }
                }
            }

            if !effortList.isEmpty {
                let currentEffortLabel = selectedEffort.isEmpty ? "默认" : HubSessionDisplayHelper.effortLabel(selectedEffort)
                optionMenuRow(
                    title: targetHarness == "openclaw" ? "思考档位" : "推理深度",
                    selectedText: currentEffortLabel
                ) {
                    Button {
                        selectedEffort = ""
                    } label: {
                        if selectedEffort.isEmpty {
                            Label("默认", systemImage: "checkmark")
                        } else {
                            Text("默认")
                        }
                    }
                    ForEach(effortList, id: \.self) { lv in
                        let lvLabel = HubSessionDisplayHelper.effortLabel(lv)
                        Button {
                            selectedEffort = lv
                        } label: {
                            if selectedEffort == lv {
                                Label(lvLabel, systemImage: "checkmark")
                            } else {
                                Text(lvLabel)
                            }
                        }
                    }
                }
            }

            if !permList.isEmpty {
                let defaultPermLabel = "默认 (\(permList.first ?? "auto"))"
                let currentPermLabel = selectedPermission.isEmpty ? defaultPermLabel : selectedPermission
                optionMenuRow(title: "权限预设", selectedText: currentPermLabel) {
                    Button {
                        selectedPermission = ""
                    } label: {
                        if selectedPermission.isEmpty {
                            Label(defaultPermLabel, systemImage: "checkmark")
                        } else {
                            Text(defaultPermLabel)
                        }
                    }
                    ForEach(permList, id: \.self) { p in
                        Button {
                            selectedPermission = p
                        } label: {
                            if selectedPermission == p {
                                Label(p, systemImage: "checkmark")
                            } else {
                                Text(p)
                            }
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(crossCardBackground)
        .task(id: targetHarness) {
            await coordinator.ensureModelsLoaded(for: targetHarness)
        }
    }

    private func optionMenuRow<Items: View>(
        title: String,
        selectedText: String,
        @ViewBuilder items: () -> Items
    ) -> some View {
        HStack(spacing: 8) {
            Text(title)
                .font(.system(size: 13))
                .foregroundStyle(HubTheme.textSecondary)
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: 8)
            Menu {
                items()
            } label: {
                HStack(spacing: 5) {
                    Text(selectedText)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(minWidth: 0, maxWidth: 205, alignment: .trailing)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(HubTheme.textTertiary)
                        .fixedSize()
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(HubTheme.surfaceElevated)
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(HubTheme.border, lineWidth: 1)
                        )
                )
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            .buttonStyle(.plain)
        }
        .padding(.vertical, 2)
    }

    // MARK: - Tab 1: Handoff

    @ViewBuilder
    private var handoffTabContent: some View {
        if let src = sourceSession {
            // Source session summary card
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text("来源会话")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(HubTheme.textTertiary)
                        .fixedSize()
                    HubHarnessBadge(src.harness, compact: true)
                    Spacer(minLength: 4)
                    if !src.model.isEmpty {
                        HubPillTag(
                            HubTheme.cleanModelDisplayLabel(src.model, options: models(for: src.harness)),
                            color: HubTheme.textSecondary
                        )
                        .layoutPriority(-1)
                    }
                }
                Text(src.title)
                    .font(.system(size: 14.5, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                if !src.cwd.isEmpty {
                    Text(src.cwd)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(HubTheme.textSecondary)
                        .lineLimit(1)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(crossCardBackground)

            engineSelectorGrid
            targetOptionsCard

            // Context mode & note
            VStack(alignment: .leading, spacing: 10) {
                Text("交接上下文打包")
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)

                Picker("上下文模式", selection: $contextMode) {
                    Text("智能摘要").tag("summary")
                    Text("最近对话").tag("recent")
                }
                .pickerStyle(.segmented)

                if contextMode == "recent" {
                    HStack(spacing: 8) {
                        Text("携带轮数")
                            .font(.system(size: 12.5))
                            .foregroundStyle(HubTheme.textSecondary)
                        Spacer()
                        ForEach([4, 8, 12], id: \.self) { turns in
                            let selected = recentTurns == turns
                            Button("\(turns) 轮") {
                                recentTurns = turns
                                coordinator.triggerHaptic(.light)
                            }
                            .font(.system(size: 12, weight: selected ? .bold : .medium))
                            .foregroundStyle(selected ? Color.white : HubTheme.textPrimary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                Capsule()
                                    .fill(selected ? HubTheme.accent : HubTheme.surfaceElevated)
                            )
                            .buttonStyle(.plain)
                        }
                    }
                }

                if !src.cwd.isEmpty {
                    Toggle("附带工作区 Git Diff", isOn: $includeDiff)
                        .font(.system(size: 13))
                        .tint(HubTheme.accent)
                }

                TextField("交接补充说明（可选，如重点排查方向）", text: $handoffNote, axis: .vertical)
                    .font(.system(size: 13.5))
                    .lineLimit(2...4)
                    .padding(9)
                    .background(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(HubTheme.surfaceElevated)
                    )
            }
            .padding(12)
            .background(crossCardBackground)

            // Collapsible preview & edit
            DisclosureGroup(isExpanded: $isPreviewExpanded) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        if let preview = previewData {
                            HubPillTag("\(preview.charCount) 字符", color: HubTheme.textSecondary)
                            HubPillTag("\(preview.turnCount) 轮上下文", color: HubTheme.textSecondary)
                            if preview.hasDiff {
                                HubPillTag("含 Diff", color: HubTheme.ok)
                            }
                        }
                        Spacer()
                        Button {
                            Task { await loadHandoffPreview(from: src) }
                        } label: {
                            if isLoadingPreview {
                                ProgressView().controlSize(.small)
                            } else {
                                Label("刷新预览", systemImage: "arrow.clockwise")
                                    .font(.system(size: 11.5, weight: .semibold))
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                        .disabled(isLoadingPreview)
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text("目标会话标题")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(HubTheme.textTertiary)
                        TextField("自动生成标题", text: $editableTitle)
                            .font(.system(size: 13))
                            .padding(8)
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(HubTheme.surfaceElevated)
                            )
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("交接内容（可直接编辑覆盖）")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(HubTheme.textTertiary)
                            Spacer()
                            if didManuallyEditPrompt, let preview = previewData {
                                Button("重置为自动生成") {
                                    editablePrompt = preview.prompt
                                    didManuallyEditPrompt = false
                                }
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(HubTheme.accent)
                            }
                        }
                        TextEditor(text: Binding(
                            get: { editablePrompt },
                            set: { newValue in
                                editablePrompt = newValue
                                didManuallyEditPrompt = true
                            }
                        ))
                        .font(.system(size: 12, design: .monospaced))
                        .frame(minHeight: 140)
                        .padding(6)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(HubTheme.surfaceElevated)
                        )
                    }
                }
                .padding(.top, 8)
            } label: {
                Label("预览并编辑交接内容", systemImage: "doc.text.magnifyingglass")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
            }
            .padding(12)
            .background(crossCardBackground)
            .onChange(of: isPreviewExpanded) { _, expanded in
                if expanded && previewData == nil {
                    Task { await loadHandoffPreview(from: src) }
                }
            }

            if let err = handoffError {
                Text(err)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(HubTheme.danger)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(crossCardBackground)
            }

            Button {
                Task { await runHandoff(from: src) }
            } label: {
                HStack(spacing: 8) {
                    if isExecutingHandoff {
                        ProgressView()
                            .tint(.white)
                            .controlSize(.small)
                    } else {
                        Image(systemName: "arrow.right.circle.fill")
                    }
                    Text(isExecutingHandoff ? "正在交接并启动目标会话…" : "确认交接并跳转")
                        .font(.system(size: 15, weight: .bold))
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 8)
            }
            .buttonStyle(.borderedProminent)
            .tint(HubTheme.accent)
            .disabled(isExecutingHandoff || !coordinator.authenticated)
        } else {
            VStack(spacing: 12) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 32))
                    .foregroundStyle(HubTheme.textTertiary)
                Text("当前未打开来源会话")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                Text("跨端交接需要绑定一个当前会话；你也可以直接切换到「跨端提问并带回」，随时向任意引擎提问。")
                    .font(.system(size: 13))
                    .foregroundStyle(HubTheme.textSecondary)
                    .multilineTextAlignment(.center)
                Button("切换到「跨端提问并带回」") {
                    coordinator.crossHarnessInitialTab = 1
                }
                .buttonStyle(.borderedProminent)
                .tint(HubTheme.accent)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 30)
            .padding(.horizontal, 18)
            .background(crossCardBackground)
        }
    }

    private func loadHandoffPreview(from src: HubSessionSummary) async {
        isLoadingPreview = true
        handoffError = nil
        defer { isLoadingPreview = false }
        do {
            let preview = try await coordinator.apiClient.previewHandoff(
                endpoint: coordinator.activeEndpoint,
                fromHarness: src.harness,
                fromSessionId: src.sessionId,
                toHarness: targetHarness,
                mode: contextMode,
                recentTurns: recentTurns,
                includeDiff: includeDiff,
                note: handoffNote
            )
            previewData = preview
            editableTitle = preview.suggestedTitle
            editablePrompt = preview.prompt
            didManuallyEditPrompt = false
        } catch {
            handoffError = "预览生成失败：\(error.localizedDescription)"
        }
    }

    private func runHandoff(from src: HubSessionSummary) async {
        isExecutingHandoff = true
        handoffError = nil
        defer { isExecutingHandoff = false }

        let titleArg = editableTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let promptOverrideArg = didManuallyEditPrompt ? editablePrompt.trimmingCharacters(in: .whitespacesAndNewlines) : ""
        let targetCwd: String? = {
            if targetHarness == "openclaw",
               let ag = availableOpenClawAgents.first(where: { $0.id == selectedAgentId }),
               !ag.workspace.isEmpty {
                return ag.workspace
            }
            return src.cwd.isEmpty ? nil : src.cwd
        }()

        let needsExtraHarnessFields =
            (targetHarness == "openclaw" && (!selectedAgentId.isEmpty || !selectedEffort.isEmpty)) ||
            (targetHarness == "muse" && !selectedMuseMode.isEmpty)

        do {
            let result: HubHandoffResult
            if needsExtraHarnessFields {
                result = try await executeHandoffWithExtendedOptions(
                    from: src,
                    targetCwd: targetCwd,
                    title: titleArg.isEmpty ? nil : titleArg,
                    promptOverride: promptOverrideArg.isEmpty ? nil : promptOverrideArg
                )
            } else {
                result = try await coordinator.apiClient.executeHandoff(
                    endpoint: coordinator.activeEndpoint,
                    fromHarness: src.harness,
                    fromSessionId: src.sessionId,
                    toHarness: targetHarness,
                    mode: contextMode,
                    recentTurns: recentTurns,
                    includeDiff: includeDiff,
                    note: handoffNote,
                    title: titleArg.isEmpty ? nil : titleArg,
                    cwd: targetCwd,
                    model: selectedModel.isEmpty ? nil : selectedModel,
                    reasoningEffort: selectedEffort.isEmpty ? nil : selectedEffort,
                    permission: selectedPermission.isEmpty ? nil : selectedPermission,
                    promptOverride: promptOverrideArg.isEmpty ? nil : promptOverrideArg
                )
            }

            coordinator.triggerNotifyHaptic(.success)
            coordinator.showCrossHarnessSheet = false
            dismiss()
            coordinator.showToast("已交接至 \(HubTheme.harnessTitle(result.harness.isEmpty ? targetHarness : result.harness))")
            await coordinator.jumpToSessionFromAnywhere(
                harness: result.harness.isEmpty ? targetHarness : result.harness,
                sessionId: result.sessionId,
                title: result.title
            )
        } catch {
            handoffError = "交接失败：\(error.localizedDescription)"
            coordinator.triggerNotifyHaptic(.error)
        }
    }

    // MARK: - Tab 2: Relay (Ask & Return)

    private var isRelayInFlight: Bool {
        relayWorkTask != nil
    }

    @ViewBuilder
    private var relayTabContent: some View {
        Text("保持当前会话不离开，临时向另一引擎提问并把回复带回当前输入框。")
            .font(.system(size: 12.5))
            .foregroundStyle(HubTheme.textSecondary)

        engineSelectorGrid
        targetOptionsCard

        VStack(alignment: .leading, spacing: 10) {
            if let src = sourceSession {
                Toggle(isOn: $relayIncludeContext) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("附带当前会话摘要")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(HubTheme.textPrimary)
                        Text(src.title)
                            .font(.system(size: 11.5))
                            .foregroundStyle(HubTheme.textSecondary)
                            .lineLimit(1)
                    }
                }
                .tint(HubTheme.accent)
            }

            VStack(alignment: .leading, spacing: 5) {
                Text("跨端提问内容")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                ZStack(alignment: .topLeading) {
                    TextEditor(text: $relayPrompt)
                        .font(.system(size: 14))
                        .frame(minHeight: 104)
                        .padding(6)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(HubTheme.surfaceElevated)
                        )
                    if relayPrompt.isEmpty {
                        Text("输入需要目标引擎协助回答、联网核实或复核的问题…")
                            .font(.system(size: 13.5))
                            .foregroundStyle(HubTheme.textTertiary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 14)
                            .allowsHitTesting(false)
                    }
                }
            }

            if isRelayInFlight {
                HStack(spacing: 10) {
                    ProgressView()
                    VStack(alignment: .leading, spacing: 2) {
                        Text("正在等待 \(HubTheme.harnessTitle(targetHarness)) 回复…")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(HubTheme.textPrimary)
                        Text("已等待 \(HubTheme.formatDuration(seconds: relayElapsedSeconds))")
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(HubTheme.textSecondary)
                    }
                    Spacer()
                    Button("取消等待", role: .destructive) {
                        cancelRelayTasks()
                        coordinator.showToast("已取消等待（对方仍在后台执行）")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(HubTheme.accent.opacity(0.11))
                )
            } else {
                Button {
                    startRelaySend()
                } label: {
                    Label("发送跨端提问", systemImage: "paperplane.fill")
                        .font(.system(size: 15, weight: .bold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 7)
                }
                .buttonStyle(.borderedProminent)
                .tint(HubTheme.accent)
                .disabled(relayPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !coordinator.authenticated)
            }
        }
        .padding(12)
        .background(crossCardBackground)

        if let err = relayError {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(HubTheme.danger)
                Text(err)
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.danger)
            }
            .padding(11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(crossCardBackground)
        }

        if let result = relayResult {
            relayResultCard(result)
        }
    }

    private func relayResultCard(_ result: HubRelayResult) -> some View {
        let resHarness = result.harness.isEmpty ? targetHarness : result.harness
        let meta = relayStatusMeta(result.status)
        let cleanReply = result.reply.trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                HubHarnessBadge(resHarness, compact: false)
                HubPillTag(meta.title, color: meta.color, icon: meta.icon)
                if result.durationMs > 0 {
                    HubPillTag(HubTheme.formatDuration(seconds: max(1, Int(result.durationMs / 1000.0))), color: HubTheme.textSecondary)
                }
                Spacer()
            }

            if result.status == "waiting_input" {
                if let interaction = result.pendingInteraction, interaction.requestId != answeredRelayRequestId {
                    PendingInteractionCardView(coordinator: coordinator, interaction: interaction) {
                        relayInteractionResponded(interaction, in: result)
                    }
                    .id(interaction.requestId)
                    .disabled(isRelayInFlight || !coordinator.authenticated || relayEndpoint != coordinator.activeEndpoint)
                } else {
                    let detail = result.pendingInteractionTitle.isEmpty
                        ? "请前往目标会话查看待处理的问题或确认项。"
                        : "目标引擎等待确认：「\(result.pendingInteractionTitle)」"
                    Text(detail)
                        .font(.system(size: 12.5))
                        .foregroundStyle(HubTheme.warn)
                        .padding(9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 8).fill(HubTheme.warn.opacity(0.12)))
                }
            } else if result.status == "timeout" {
                Text("目标引擎仍在后台处理中，你可以点击「继续等待 (+60s)」或直接跳转到对方会话查看实时输出。")
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.warn)
                    .padding(9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 8).fill(HubTheme.warn.opacity(0.12)))
            }

            if !result.error.isEmpty {
                Text(result.error)
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.danger)
            }

            if !cleanReply.isEmpty {
                Divider().overlay(HubTheme.border)
                let coord = coordinator
                RichMarkdownView(
                    text: cleanReply,
                    sourceLabel: HubTheme.harnessTitle(resHarness),
                    messageId: "relay-\(result.relayId.isEmpty ? result.runId : result.relayId)",
                    allowPartialQuote: false,
                    loadImage: { path in await coord.loadAuthenticatedMediaData(path: path) }
                )
            } else if result.status == "completed" {
                Text("对方已完成本轮执行，但未返回纯文本回复，可跳转到对方会话查看详情。")
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.textSecondary)
            }

            Divider().overlay(HubTheme.border)

            // Action buttons
            VStack(spacing: 8) {
                if !cleanReply.isEmpty {
                    HStack(spacing: 8) {
                        Button {
                            let formatted = formatRelayInsertText(result: result, harness: resHarness)
                            coordinator.insertRelayReplyIntoComposer(formatted)
                            dismiss()
                        } label: {
                            Label("插入输入框", systemImage: "text.insert")
                                .font(.system(size: 13, weight: .semibold))
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(HubTheme.accent)

                        Button {
                            UIPasteboard.general.string = cleanReply
                            coordinator.triggerHaptic(.light)
                            coordinator.showToast("已复制跨端回复")
                        } label: {
                            Label("复制回复", systemImage: "doc.on.doc")
                                .font(.system(size: 13, weight: .semibold))
                        }
                        .buttonStyle(.bordered)
                    }
                }

                HStack(spacing: 8) {
                    if result.isResumable {
                        let waitForReply = result.status != "waiting_input"
                        Button {
                            startContinueWait(runId: result.runId, waitForReply: waitForReply)
                        } label: {
                            Label(waitForReply ? "继续等待 (+60s)" : "刷新回复", systemImage: "clock.arrow.circlepath")
                                .font(.system(size: 12.5, weight: .semibold))
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .tint(HubTheme.warn)
                        .disabled(isRelayInFlight)
                    }

                    if !result.sessionId.isEmpty {
                        Button {
                            cancelRelayTasks()
                            coordinator.showCrossHarnessSheet = false
                            dismiss()
                            Task {
                                await coordinator.jumpToSessionFromAnywhere(
                                    harness: resHarness,
                                    sessionId: result.sessionId,
                                    title: result.link?.toTitle ?? ""
                                )
                            }
                        } label: {
                            Label("跳转到对方会话 ↗", systemImage: "arrow.up.right.square")
                                .font(.system(size: 12.5, weight: .semibold))
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .tint(HubTheme.accent)
                    }
                }
            }
        }
        .padding(13)
        .background(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .fill(HubTheme.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                        .stroke(meta.color.opacity(0.4), lineWidth: 1.0)
                )
        )
    }

    private func startRelayTimer() {
        relayTimerTask?.cancel()
        relayElapsedSeconds = 0
        relayTimerTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard !Task.isCancelled else { return }
                relayElapsedSeconds += 1
            }
        }
    }

    private func cancelRelayTasks() {
        relayWorkTask?.cancel()
        relayWorkTask = nil
        relayTimerTask?.cancel()
        relayTimerTask = nil
    }

    private func startRelaySend() {
        let prompt = relayPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, !isRelayInFlight, coordinator.authenticated,
              let endpoint = relayEndpoint, endpoint == coordinator.activeEndpoint else { return }
        relayError = nil
        relayResult = nil
        answeredRelayRequestId = nil
        relayPromptSent = prompt
        startRelayTimer()

        let src = relaySourceSession
        coordinator.saveResumableRelay(nil, prompt: "", from: src)
        let chosenHarness = targetHarness
        let chosenModel = selectedModel
        let chosenEffort = selectedEffort
        let chosenPermission = selectedPermission
        let chosenAgent = selectedAgentId
        let chosenMuseMode = selectedMuseMode
        let includeCtx = relayIncludeContext && src != nil
        let targetCwd: String? = {
            if chosenHarness == "openclaw",
               let ag = availableOpenClawAgents.first(where: { $0.id == chosenAgent }),
               !ag.workspace.isEmpty {
                return ag.workspace
            }
            guard let src, !src.cwd.isEmpty, !src.cwd.hasPrefix("__"),
                  !src.harness.hasPrefix("remote:"), !chosenHarness.hasPrefix("remote:") else { return nil }
            return src.cwd
        }()
        let needsExtraFields =
            (chosenHarness == "openclaw" && (!chosenAgent.isEmpty || !chosenEffort.isEmpty)) ||
            (chosenHarness == "muse" && !chosenMuseMode.isEmpty)

        relayWorkTask = Task {
            defer { finishRelayWork() }
            do {
                let res: HubRelayResult
                if needsExtraFields {
                    res = try await executeRelayWithExtendedOptions(
                        endpoint: endpoint,
                        from: src,
                        toHarness: chosenHarness,
                        prompt: prompt,
                        includeSourceContext: includeCtx,
                        targetCwd: targetCwd,
                        model: chosenModel,
                        effort: chosenEffort,
                        permission: chosenPermission,
                        agentId: chosenAgent,
                        museMode: chosenMuseMode
                    )
                } else {
                    res = try await coordinator.apiClient.executeRelay(
                        endpoint: endpoint,
                        fromHarness: src?.harness ?? "",
                        fromSessionId: src?.sessionId ?? "",
                        toHarness: chosenHarness,
                        prompt: prompt,
                        includeSourceContext: includeCtx,
                        mode: "summary",
                        recentTurns: 6,
                        wait: true,
                        timeoutMs: 120_000,
                        cwd: targetCwd,
                        model: chosenModel.isEmpty ? nil : chosenModel,
                        reasoningEffort: chosenEffort.isEmpty ? nil : chosenEffort,
                        permission: chosenPermission.isEmpty ? nil : chosenPermission
                    )
                }
                guard isCurrentRelayEndpoint(endpoint) else { return }
                applyRelayResult(res)
            } catch {
                guard isCurrentRelayEndpoint(endpoint) else { return }
                relayError = "跨端提问失败：\(error.localizedDescription)"
                coordinator.triggerNotifyHaptic(.error)
            }
        }
    }

    private func startContinueWait(runId: String, waitForReply: Bool = true) {
        guard !runId.isEmpty, !isRelayInFlight, coordinator.authenticated,
              let endpoint = relayEndpoint, endpoint == coordinator.activeEndpoint else { return }
        relayError = nil
        startRelayTimer()

        relayWorkTask = Task {
            defer { finishRelayWork() }
            do {
                let res = try await coordinator.apiClient.pollRelay(
                    endpoint: endpoint,
                    runId: runId,
                    wait: waitForReply,
                    timeoutMs: 60_000
                )
                guard isCurrentRelayEndpoint(endpoint) else { return }
                guard res.runId == runId else {
                    relayError = "收到的回复与原提问不匹配。"
                    return
                }
                applyRelayResult(res)
            } catch {
                guard isCurrentRelayEndpoint(endpoint) else { return }
                relayError = "读取跨端回复失败：\(error.localizedDescription)"
            }
        }
    }

    private func relayInteractionResponded(_ interaction: HubPendingInteraction, in result: HubRelayResult) {
        guard let endpoint = relayEndpoint, isCurrentRelayEndpoint(endpoint),
              relayResult?.runId == result.runId,
              relayResult?.pendingInteraction?.requestId == interaction.requestId else { return }
        answeredRelayRequestId = interaction.requestId
        var resumed = result
        resumed.status = "running"
        resumed.pendingInteraction = nil
        resumed.pendingInteractionTitle = ""
        applyRelayResult(resumed)
        startContinueWait(runId: result.runId)
    }

    private func isCurrentRelayEndpoint(_ endpoint: HubEndpoint) -> Bool {
        !Task.isCancelled && coordinator.authenticated && coordinator.activeEndpoint == endpoint && relayEndpoint == endpoint
    }

    private func applyRelayResult(_ result: HubRelayResult) {
        relayResult = result
        coordinator.saveResumableRelay(result, prompt: relayPromptSent, from: relaySourceSession)
        if result.status == "completed" { coordinator.triggerNotifyHaptic(.success) }
    }

    private func finishRelayWork() {
        // A cancelled task can finish after a new wait has started.
        guard !Task.isCancelled else { return }
        relayTimerTask?.cancel()
        relayTimerTask = nil
        relayWorkTask = nil
    }

    private func formatRelayInsertText(result: HubRelayResult, harness: String) -> String {
        let engineLabel = HubTheme.harnessTitle(harness)
        let titlePart = (result.link?.toTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let header = titlePart.isEmpty
            ? "[跨端回复 · \(engineLabel)]"
            : "[跨端回复 · \(engineLabel) · \(String(titlePart.prefix(48)))]"
        let cleanPrompt = (relayPromptSent.isEmpty ? relayPrompt : relayPromptSent)
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanReply = result.reply
            .replacingOccurrences(of: "\r\n", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        var lines: [String] = [header]
        if !cleanPrompt.isEmpty {
            lines.append("> **提问**：\(String(cleanPrompt.prefix(120)))")
            lines.append(">")
        }
        for line in cleanReply.split(separator: "\n", omittingEmptySubsequences: false) {
            lines.append(line.isEmpty ? ">" : "> \(line)")
        }
        return lines.joined(separator: "\n")
    }

    private func relayStatusMeta(_ status: String) -> (title: String, color: Color, icon: String) {
        switch status.lowercased() {
        case "completed": return ("已完成", HubTheme.ok, "checkmark.circle.fill")
        case "waiting_input": return ("待对方确认", HubTheme.warn, "exclamationmark.bubble.fill")
        case "timeout": return ("等待超时", HubTheme.warn, "clock.badge.exclamationmark")
        case "error", "failed": return ("执行失败", HubTheme.danger, "xmark.octagon.fill")
        default: return ("运行中", HubTheme.accent, "hourglass")
        }
    }

    // Extended JSON helpers used only when OpenClaw agentId/thinking or Muse museMode is selected
    private func executeHandoffWithExtendedOptions(
        from src: HubSessionSummary,
        targetCwd: String?,
        title: String?,
        promptOverride: String?
    ) async throws -> HubHandoffResult {
        var body: [String: Any] = [
            "fromHarness": src.harness,
            "fromSessionId": src.sessionId,
            "toHarness": targetHarness,
            "mode": contextMode == "recent" ? "recent" : "summary",
            "recentTurns": recentTurns,
            "includeDiff": includeDiff,
            "note": handoffNote,
        ]
        if let v = title, !v.isEmpty { body["title"] = v }
        if let v = targetCwd, !v.isEmpty { body["cwd"] = v }
        if !selectedModel.isEmpty { body["model"] = selectedModel }
        if targetHarness == "openclaw" {
            if !selectedAgentId.isEmpty { body["agentId"] = selectedAgentId }
            if !selectedEffort.isEmpty { body["thinking"] = selectedEffort }
        } else if !selectedEffort.isEmpty {
            body["reasoningEffort"] = selectedEffort
        }
        if targetHarness == "muse", !selectedMuseMode.isEmpty {
            body["museMode"] = selectedMuseMode
        }
        if !selectedPermission.isEmpty { body["permission"] = selectedPermission }
        if let v = promptOverride, !v.isEmpty { body["promptOverride"] = v }

        let data = try await postCrossHarnessJSON(path: "/api/cross-harness/handoff", body: body, timeout: 35)
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubHandoffResult.fromJSON(obj)
    }

    private func executeRelayWithExtendedOptions(
        endpoint: HubEndpoint,
        from src: HubSessionSummary?,
        toHarness: String,
        prompt: String,
        includeSourceContext: Bool,
        targetCwd: String?,
        model: String,
        effort: String,
        permission: String,
        agentId: String,
        museMode: String
    ) async throws -> HubRelayResult {
        var body: [String: Any] = [
            "toHarness": toHarness,
            "prompt": prompt,
            "includeSourceContext": includeSourceContext,
            "mode": "summary",
            "recentTurns": 6,
            "wait": true,
            "timeoutMs": 120_000,
        ]
        if let src {
            body["fromHarness"] = src.harness
            body["fromSessionId"] = src.sessionId
        }
        if let v = targetCwd, !v.isEmpty { body["cwd"] = v }
        if !model.isEmpty { body["model"] = model }
        if toHarness == "openclaw" {
            if !agentId.isEmpty { body["agentId"] = agentId }
            if !effort.isEmpty { body["thinking"] = effort }
        } else if !effort.isEmpty {
            body["reasoningEffort"] = effort
        }
        if toHarness == "muse", !museMode.isEmpty {
            body["museMode"] = museMode
        }
        if !permission.isEmpty { body["permission"] = permission }

        let data = try await postCrossHarnessJSON(path: "/api/cross-harness/relay", body: body, timeout: 135, endpoint: endpoint)
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return HubRelayResult.fromJSON(obj)
    }

    private func postCrossHarnessJSON(path: String, body: [String: Any], timeout: TimeInterval, endpoint: HubEndpoint? = nil) async throws -> Data {
        let destination = endpoint ?? coordinator.activeEndpoint
        guard let baseURL = destination.baseURL,
              var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        else {
            throw HubAPIError.invalidEndpoint
        }
        let basePath = comps.path.hasSuffix("/") ? String(comps.path.dropLast()) : comps.path
        comps.path = basePath + path
        comps.query = nil
        comps.fragment = nil
        guard let url = comps.url else { throw HubAPIError.invalidEndpoint }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(destination.originString ?? destination.baseURLString, forHTTPHeaderField: "Origin")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let session = await coordinator.apiClient.urlSession
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw HubAPIError.httpStatus(0, "非 HTTP 响应")
        }
        if http.statusCode == 401 {
            throw HubAPIError.unauthorized
        }
        if !(200...299).contains(http.statusCode) {
            let errObj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let msg = (errObj?["error"] as? String) ?? "HTTP \(http.statusCode)"
            if http.statusCode == 503, (errObj?["code"] as? String) == "MAINTENANCE_DRAINING" {
                let retry = (errObj?["retryAfterSec"] as? Int) ?? 5
                throw HubAPIError.maintenanceDraining(retryAfterSec: retry, message: msg)
            }
            throw HubAPIError.httpStatus(http.statusCode, msg)
        }
        return data
    }

    private var crossCardBackground: some View {
        RoundedRectangle(cornerRadius: 13, style: .continuous)
            .fill(HubTheme.surface)
            .overlay(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .stroke(HubTheme.border, lineWidth: 0.8)
            )
    }
}

// MARK: - 3. JumpPaletteSheet

private struct JumpQuickAction: Identifiable {
    let id: String
    let title: String
    let subtitle: String
    let icon: String
    let color: Color
    let keywords: String
    let isEnabled: Bool
    let perform: () -> Void
}

public struct JumpPaletteSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @FocusState private var isSearchFocused: Bool

    @State private var query: String = ""
    @State private var frozenSessions: [HubSessionSummary] = []
    @State private var frozenInteractions: [HubPendingInteraction] = []
    @State private var frozenUnreadKeys: Set<String> = []
    @State private var didFreeze: Bool = false

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(HubTheme.accent)
                    TextField("搜索会话、路径、引擎或快捷操作…", text: $query)
                        .font(.system(size: 15))
                        .foregroundStyle(HubTheme.textPrimary)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($isSearchFocused)
                    if !query.isEmpty {
                        Button {
                            query = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(HubTheme.textTertiary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(HubTheme.surfaceElevated)
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(HubTheme.border, lineWidth: 0.8)
                        )
                )
                .padding(.horizontal, 14)
                .padding(.vertical, 10)

                List {
                    let cleanQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
                    let matchedSessions = visibleSessions(for: cleanQuery)
                    let matchedActions = visibleActions(for: cleanQuery)

                    if !matchedSessions.isEmpty {
                        Section(cleanQuery.isEmpty ? "焦点会话（按紧急度排序 · Top 6）" : "匹配会话 (\(matchedSessions.count))") {
                            ForEach(matchedSessions) { session in
                                Button {
                                    dismiss()
                                    Task { await coordinator.openSession(session, pushIfNeeded: true) }
                                } label: {
                                    jumpSessionRow(session)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    if !matchedActions.isEmpty {
                        Section(cleanQuery.isEmpty ? "快捷动作" : "匹配动作") {
                            ForEach(matchedActions) { action in
                                Button {
                                    action.perform()
                                } label: {
                                    HStack(spacing: 11) {
                                        Image(systemName: action.icon)
                                            .font(.system(size: 14, weight: .semibold))
                                            .foregroundStyle(action.isEnabled ? action.color : HubTheme.textTertiary)
                                            .frame(width: 28, height: 28)
                                            .background(
                                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                                    .fill((action.isEnabled ? action.color : HubTheme.textTertiary).opacity(0.14))
                                            )
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(action.title)
                                                .font(.system(size: 14, weight: .semibold))
                                                .foregroundStyle(action.isEnabled ? HubTheme.textPrimary : HubTheme.textTertiary)
                                            if !action.subtitle.isEmpty {
                                                Text(action.subtitle)
                                                    .font(.system(size: 11.5))
                                                    .foregroundStyle(HubTheme.textSecondary)
                                                    .lineLimit(1)
                                            }
                                        }
                                        Spacer()
                                        Image(systemName: "chevron.right")
                                            .font(.system(size: 11, weight: .semibold))
                                            .foregroundStyle(HubTheme.textTertiary)
                                    }
                                    .padding(.vertical, 2)
                                }
                                .buttonStyle(.plain)
                                .disabled(!action.isEnabled)
                            }
                        }
                    }

                    if matchedSessions.isEmpty && matchedActions.isEmpty {
                        ContentUnavailableView(
                            "没有匹配结果",
                            systemImage: "magnifyingglass",
                            description: Text("尝试更换关键词，或清空搜索查看焦点会话与快捷动作。")
                        )
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
            }
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle("快速跳转")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .onAppear {
                if !didFreeze {
                    frozenSessions = coordinator.sessions
                    frozenInteractions = coordinator.pendingInteractions
                    frozenUnreadKeys = coordinator.unreadSessionKeys
                    didFreeze = true
                }
                isSearchFocused = true
            }
        }
    }

    private func attentionPriority(for s: HubSessionSummary) -> Int {
        let hasPending = frozenInteractions.contains { $0.harness == s.harness && $0.sessionId == s.sessionId }
        if s.isWaitingInput || hasPending { return 0 }
        if frozenUnreadKeys.contains(s.id) { return 1 }
        if s.isRunning { return 2 }
        if s.status == "error" || s.status == "failed" { return 3 }
        if s.pinned { return 4 }
        return 5
    }

    private func attentionSortedSessions() -> [HubSessionSummary] {
        frozenSessions.sorted { lhs, rhs in
            let p1 = attentionPriority(for: lhs)
            let p2 = attentionPriority(for: rhs)
            if p1 != p2 { return p1 < p2 }
            return lhs.updatedAtMs > rhs.updatedAtMs
        }
    }

    private func visibleSessions(for cleanQuery: String) -> [HubSessionSummary] {
        let sorted = attentionSortedSessions()
        if cleanQuery.isEmpty {
            return Array(sorted.prefix(6))
        }
        let scored: [(session: HubSessionSummary, score: Int)] = sorted.compactMap { s in
            let haystack = "\(s.title) \(s.harness) \(s.harnessDisplayName) \(s.cwd) \(s.model) \(s.groupName) \(s.preview) \(s.sessionId)"
            guard let score = fuzzyScore(query: cleanQuery, text: haystack, primaryText: s.title) else { return nil }
            return (s, score)
        }
        return scored
            .sorted { lhs, rhs in
                if lhs.score != rhs.score { return lhs.score > rhs.score }
                let p1 = attentionPriority(for: lhs.session)
                let p2 = attentionPriority(for: rhs.session)
                if p1 != p2 { return p1 < p2 }
                return lhs.session.updatedAtMs > rhs.session.updatedAtMs
            }
            .prefix(14)
            .map(\.session)
    }

    private var allQuickActions: [JumpQuickAction] {
        let activeCwd = coordinator.activeDetail?.session.cwd ?? ""
        let nextAppearance: HubAppearanceMode = {
            switch coordinator.appearanceMode {
            case .system: return .dark
            case .dark: return .light
            case .light: return .system
            }
        }()

        return [
            JumpQuickAction(
                id: "diff",
                title: "查看 Git Diff",
                subtitle: activeCwd.isEmpty ? "请先打开包含本地目录的会话" : activeCwd,
                icon: "plus.forwardslash.minus",
                color: HubTheme.ok,
                keywords: "git diff 差异 批注 代码",
                isEnabled: !activeCwd.isEmpty,
                perform: {
                    coordinator.requestSheetAfterJumpPalette(.diff)
                }
            ),
            JumpQuickAction(
                id: "handoff",
                title: "跨端交接",
                subtitle: "打包当前会话并交接至其他引擎",
                icon: "arrow.triangle.branch",
                color: HubTheme.accent,
                keywords: "handoff 交接 跨端 切换引擎",
                isEnabled: true,
                perform: {
                    coordinator.requestSheetAfterJumpPalette(.crossHarness(initialTab: 0))
                }
            ),
            JumpQuickAction(
                id: "relay",
                title: "跨端提问并带回",
                subtitle: "向其他引擎临时提问并把回复插回输入框",
                icon: "arrow.left.arrow.right.circle",
                color: HubTheme.accent,
                keywords: "relay 跨端提问 带回 协助",
                isEnabled: true,
                perform: {
                    coordinator.requestSheetAfterJumpPalette(.crossHarness(initialTab: 1))
                }
            ),
            JumpQuickAction(
                id: "launchpad",
                title: "新开会话",
                subtitle: "打开七端启动台创建新对话",
                icon: "square.and.pencil",
                color: HubTheme.accent,
                keywords: "new launchpad 新建 新开 会话 启动台",
                isEnabled: true,
                perform: {
                    coordinator.requestSheetAfterJumpPalette(.launchpad)
                }
            ),
            JumpQuickAction(
                id: "tab-assistant",
                title: "切换至 统一助手",
                subtitle: "自动路由与验收总控台",
                icon: "sparkles",
                color: HubTheme.accent,
                keywords: "assistant 助手 派活 路由",
                isEnabled: true,
                perform: {
                    dismiss()
                    coordinator.selectedTab = .assistant
                }
            ),
            JumpQuickAction(
                id: "tab-runtime",
                title: "切换至 运行与订阅",
                subtitle: "额度水位、网关探活、主机资源与定时任务",
                icon: "waveform.path.ecg",
                color: HubTheme.ok,
                keywords: "runtime subscriptions 运行 订阅 额度 监控",
                isEnabled: true,
                perform: {
                    dismiss()
                    coordinator.selectedTab = .runtime
                }
            ),
            JumpQuickAction(
                id: "tab-skills",
                title: "切换至 技能与模型",
                subtitle: "五端技能矩阵与统一模型目录",
                icon: "square.grid.2x2.fill",
                color: HubTheme.warn,
                keywords: "skills models 技能 模型 软链",
                isEnabled: true,
                perform: {
                    dismiss()
                    coordinator.selectedTab = .skills
                }
            ),
            JumpQuickAction(
                id: "tab-kb",
                title: "切换至 统一记忆",
                subtitle: "SIM v2 演化问题、红线与每日复盘",
                icon: "books.vertical.fill",
                color: HubTheme.accent,
                keywords: "kb memory sim 记忆 知识库 红线 复盘",
                isEnabled: true,
                perform: {
                    dismiss()
                    coordinator.selectedTab = .kb
                }
            ),
            JumpQuickAction(
                id: "appearance",
                title: "切换外观深浅色",
                subtitle: "当前：\(coordinator.appearanceMode.title) → 点击切换为「\(nextAppearance.title)」",
                icon: "circle.lefthalf.filled",
                color: HubTheme.textSecondary,
                keywords: "theme appearance dark light 深色 浅色 外观 主题",
                isEnabled: true,
                perform: {
                    coordinator.setAppearanceMode(nextAppearance)
                    coordinator.triggerHaptic(.light)
                    coordinator.showToast("外观已切换为「\(nextAppearance.title)」")
                }
            ),
        ]
    }

    private func visibleActions(for cleanQuery: String) -> [JumpQuickAction] {
        let actions = allQuickActions
        if cleanQuery.isEmpty { return actions }
        return actions.compactMap { act -> (JumpQuickAction, Int)? in
            let hay = "\(act.title) \(act.subtitle) \(act.keywords)"
            guard let score = fuzzyScore(query: cleanQuery, text: hay, primaryText: act.title) else { return nil }
            return (act, score)
        }
        .sorted { $0.1 > $1.1 }
        .map(\.0)
    }

    private func jumpSessionRow(_ s: HubSessionSummary) -> some View {
        let prio = attentionPriority(for: s)
        let glyph: (symbol: String, color: Color) = {
            switch prio {
            case 0: return ("exclamationmark.circle.fill", HubTheme.warn)
            case 1: return ("circle.fill", HubTheme.accent)
            case 2: return ("clock.fill", HubTheme.accent)
            case 3: return ("xmark.circle.fill", HubTheme.danger)
            case 4: return ("pin.fill", HubTheme.warn)
            default: return ("bubble.left.fill", HubTheme.textTertiary)
            }
        }()
        let subtitle = !s.waitingPrompt.isEmpty ? s.waitingPrompt : (!s.progressText.isEmpty ? s.progressText : s.preview)

        return HStack(alignment: .top, spacing: 10) {
            Image(systemName: glyph.symbol)
                .font(.system(size: 13))
                .foregroundStyle(glyph.color)
                .padding(.top, 3)

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    HubHarnessBadge(s.harness, compact: true)
                    Text(s.title)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(HubTheme.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(HubTheme.relativeTime(fromMs: s.updatedAtMs))
                        .font(.system(size: 11))
                        .foregroundStyle(HubTheme.textTertiary)
                }
                if !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.system(size: 12))
                        .foregroundStyle(HubTheme.textSecondary)
                        .lineLimit(1)
                }
            }
        }
        .padding(.vertical, 2)
    }

    private func fuzzyScore(query: String, text: String, primaryText: String) -> Int? {
        let q = query.lowercased()
        let t = text.lowercased()
        let p = primaryText.lowercased()
        let tokens = q.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !tokens.isEmpty else { return 0 }

        var totalScore = 0
        for tok in tokens {
            if p.hasPrefix(tok) {
                totalScore += 120
            } else if p.contains(tok) {
                totalScore += 80
            } else if t.contains(tok) {
                totalScore += 45
            } else if isSubsequence(tok, in: t) {
                totalScore += 20
            } else {
                return nil
            }
        }
        return totalScore
    }

    private func isSubsequence(_ needle: String, in haystack: String) -> Bool {
        var idx = needle.startIndex
        for ch in haystack where idx < needle.endIndex {
            if ch == needle[idx] {
                idx = needle.index(after: idx)
            }
        }
        return idx == needle.endIndex
    }
}

// MARK: - 4. ActivityInboxSheet

public struct ActivityInboxSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss

    @State private var approvingRequestIds: Set<String> = []

    public init(coordinator: AppCoordinator) {
        self.coordinator = coordinator
    }

    private var unreadSessions: [HubSessionSummary] {
        coordinator.sessions
            .filter { coordinator.unreadSessionKeys.contains($0.id) }
            .sorted { $0.updatedAtMs > $1.updatedAtMs }
    }

    private var runningSessions: [HubSessionSummary] {
        coordinator.sessions
            .filter { $0.isRunning || $0.isWaitingInput }
            .sorted { $0.updatedAtMs > $1.updatedAtMs }
    }

    private var recentErrorSessions: [HubSessionSummary] {
        Array(
            coordinator.sessions
                .filter { $0.status == "error" || $0.status == "failed" }
                .sorted { $0.updatedAtMs > $1.updatedAtMs }
                .prefix(4)
        )
    }

    public var body: some View {
        NavigationStack {
            Group {
                if coordinator.pendingInteractions.isEmpty &&
                    unreadSessions.isEmpty &&
                    runningSessions.isEmpty &&
                    recentErrorSessions.isEmpty {
                    ContentUnavailableView(
                        "收件箱很安静",
                        systemImage: "tray",
                        description: Text("暂无待审批请求、未读完成提醒、进行中任务或异常会话。")
                    )
                } else {
                    List {
                        // 1. 等你确认
                        if !coordinator.pendingInteractions.isEmpty {
                            Section {
                                ForEach(coordinator.pendingInteractions) { item in
                                    pendingInteractionRow(item)
                                }
                            } header: {
                                Text("⚡ 等你确认 (\(coordinator.pendingInteractions.count))")
                                    .foregroundStyle(HubTheme.warn)
                            }
                        }

                        // 2. 已完成未读
                        if !unreadSessions.isEmpty || !coordinator.unreadSessionKeys.isEmpty {
                            Section {
                                ForEach(unreadSessions) { session in
                                    Button {
                                        dismiss()
                                        Task { await coordinator.openSession(session, pushIfNeeded: true) }
                                    } label: {
                                        inboxSessionRow(
                                            session,
                                            subtitle: session.preview,
                                            accent: HubTheme.accent
                                        )
                                    }
                                    .buttonStyle(.plain)
                                }
                            } header: {
                                HStack {
                                    Text("● 已完成未读 (\(coordinator.unreadSessionKeys.count))")
                                        .foregroundStyle(HubTheme.accent)
                                    Spacer()
                                    Button("全部已读") {
                                        coordinator.markAllSessionsRead()
                                    }
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(HubTheme.accent)
                                    .textCase(nil)
                                }
                            }
                        }

                        // 3. 运行中
                        if !runningSessions.isEmpty {
                            Section {
                                ForEach(runningSessions) { session in
                                    Button {
                                        dismiss()
                                        Task { await coordinator.openSession(session, pushIfNeeded: true) }
                                    } label: {
                                        inboxSessionRow(
                                            session,
                                            subtitle: session.progressText.isEmpty ? session.waitingPrompt : session.progressText,
                                            accent: session.isWaitingInput ? HubTheme.warn : HubTheme.accent
                                        )
                                    }
                                    .buttonStyle(.plain)
                                }
                            } header: {
                                Text("◐ 运行中 (\(runningSessions.count))")
                                    .foregroundStyle(HubTheme.accent)
                            }
                        }

                        // 4. 最近异常 (Top 4)
                        if !recentErrorSessions.isEmpty {
                            Section {
                                ForEach(recentErrorSessions) { session in
                                    Button {
                                        dismiss()
                                        Task { await coordinator.openSession(session, pushIfNeeded: true) }
                                    } label: {
                                        inboxSessionRow(
                                            session,
                                            subtitle: session.waitingPrompt.isEmpty ? session.preview : session.waitingPrompt,
                                            accent: HubTheme.danger
                                        )
                                    }
                                    .buttonStyle(.plain)
                                }
                            } header: {
                                Text("✕ 最近异常 (\(recentErrorSessions.count))")
                                    .foregroundStyle(HubTheme.danger)
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                    .scrollContentBackground(.hidden)
                }
            }
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle("动态收件箱")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }

    private func pendingInteractionRow(_ item: HubPendingInteraction) -> some View {
        let supportsQuickApprove = item.kind == "approval" || item.kind == "exit_plan_mode"
        let isApproving = approvingRequestIds.contains(item.requestId)
        let bodyText = item.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? item.message
            : item.prompt

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                HubHarnessBadge(item.harness, compact: true)
                Text(item.title.isEmpty ? "等待审批确认" : item.title)
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if item.createdAtMs > 0 {
                    Text(HubTheme.relativeTime(fromMs: item.createdAtMs))
                        .font(.system(size: 11))
                        .foregroundStyle(HubTheme.textTertiary)
                }
            }

            if !bodyText.isEmpty {
                Text(bodyText)
                    .font(.system(size: 12.5))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(3)
            }

            HStack(spacing: 8) {
                if supportsQuickApprove {
                    Button {
                        approvingRequestIds.insert(item.requestId)
                        Task {
                            await coordinator.quickApproveInteraction(item)
                            approvingRequestIds.remove(item.requestId)
                        }
                    } label: {
                        HStack(spacing: 4) {
                            if isApproving {
                                ProgressView().controlSize(.mini)
                            } else {
                                Text("✓ 一键同意")
                            }
                        }
                        .font(.system(size: 12, weight: .bold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(HubTheme.ok)
                    .disabled(isApproving)
                }

                Spacer()

                let canJump = !item.sessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                Button {
                    guard canJump else { return }
                    dismiss()
                    Task {
                        await coordinator.jumpToSessionFromAnywhere(
                            harness: item.harness,
                            sessionId: item.sessionId,
                            title: item.title
                        )
                    }
                } label: {
                    Text("去处理 →")
                        .font(.system(size: 12.5, weight: .semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(HubTheme.accent)
                .disabled(!canJump)
            }
        }
        .padding(.vertical, 4)
    }

    private func inboxSessionRow(_ session: HubSessionSummary, subtitle: String, accent: Color) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                HubHarnessBadge(session.harness, compact: true)
                Text(session.title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(HubTheme.relativeTime(fromMs: session.updatedAtMs))
                    .font(.system(size: 11))
                    .foregroundStyle(HubTheme.textTertiary)
            }
            if !subtitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(subtitle)
                    .font(.system(size: 12.5))
                    .foregroundStyle(accent == HubTheme.danger ? HubTheme.danger : HubTheme.textSecondary)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 2)
    }
}

// MARK: - 5. Native Artifact / Video / Document Preview Sheet

private struct HubArtifactPreviewModalHostModifier: ViewModifier {
    @ObservedObject var coordinator: AppCoordinator
    let preferredCwd: String

    @State private var presenterId = UUID()
    @State private var localArtifactPreview: HubArtifactPreviewRequest? = nil

    func body(content: Content) -> some View {
        content
            .environment(\.hubOpenArtifact) { req in
                localArtifactPreview = coordinator.resolveArtifactPreviewCwd(req, preferredCwd: preferredCwd)
                coordinator.triggerHaptic(.light)
            }
            .environment(\.openURL, OpenURLAction { url in
                let fallback = preferredCwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? coordinator.currentArtifactFallbackCwd
                    : preferredCwd
                if let req = HubArtifactReference.extractFromOpenURL(
                    url,
                    activeBaseURL: coordinator.activeEndpoint.baseURL,
                    fallbackCwd: fallback
                ) {
                    localArtifactPreview = coordinator.resolveArtifactPreviewCwd(req, preferredCwd: fallback)
                    coordinator.triggerHaptic(.light)
                    return .handled
                }
                return .systemAction
            })
            .onAppear {
                coordinator.registerModalArtifactPresenter(id: presenterId) { req in
                    localArtifactPreview = coordinator.resolveArtifactPreviewCwd(req, preferredCwd: preferredCwd)
                }
            }
            .onDisappear {
                coordinator.unregisterModalArtifactPresenter(id: presenterId)
            }
            .sheet(item: $localArtifactPreview) { req in
                ArtifactPreviewSheet(coordinator: coordinator, request: req)
            }
    }
}

public extension View {
    func hubArtifactPreviewHost(coordinator: AppCoordinator, preferredCwd: String = "") -> some View {
        modifier(HubArtifactPreviewModalHostModifier(coordinator: coordinator, preferredCwd: preferredCwd))
    }
}

private enum ArtifactPreviewRenderMode: Equatable {
    case loading
    case error(title: String, detail: String)
    case streamingMedia(isAudioOnly: Bool)
    case pdf(URL)
    case image(UIImage)
    case text(content: String, truncated: Bool, isMarkdown: Bool, isEmpty: Bool)
    case html(fileURL: URL?, sourceText: String, truncated: Bool)
    case embeddedQuickLook(URL)
    case downloadCard(subtitle: String)
}

private enum RichPreviewSubmode: String, CaseIterable, Identifiable {
    case rendered = "预览"
    case source = "源码"
    var id: String { rawValue }
}

public struct ArtifactPreviewSheet: View {
    @ObservedObject var coordinator: AppCoordinator
    public let request: HubArtifactPreviewRequest

    @Environment(\.dismiss) private var dismiss

    @State private var resolvedRequest: HubArtifactPreviewRequest
    @State private var displayFilename: String
    @State private var contentType: String = ""
    @State private var contentLength: Int64 = 0
    @State private var mode: ArtifactPreviewRenderMode = .loading
    @State private var submode: RichPreviewSubmode = .rendered

    @State private var player: AVPlayer? = nil
    @State private var playerStatusCancellable: AnyCancellable? = nil
    @State private var downloadedFileURL: URL? = nil
    @State private var isDownloadingFile: Bool = false
    @State private var showFullQuickLook: Bool = false
    @State private var reloadToken: Int = 0

    public init(coordinator: AppCoordinator, request: HubArtifactPreviewRequest) {
        self.coordinator = coordinator
        self.request = request
        let resolved = coordinator.resolveArtifactPreviewCwd(request)
        _resolvedRequest = State(initialValue: resolved)
        _displayFilename = State(initialValue: resolved.filename)
    }

    private var fileExtension: String {
        HubArtifactReference.fileExtension(for: displayFilename.isEmpty ? resolvedRequest.path : displayFilename)
    }

    private var formattedSize: String {
        guard contentLength > 0 else { return "" }
        let fmt = ByteCountFormatter()
        fmt.allowedUnits = [.useBytes, .useKB, .useMB, .useGB]
        fmt.countStyle = .file
        return fmt.string(fromByteCount: contentLength)
    }

    private var canShowToolbarActions: Bool {
        if case .loading = mode { return false }
        if case .error = mode { return false }
        return true
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                metadataHeaderBar
                Divider().overlay(HubTheme.border)
                contentBody
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .background(HubTheme.canvas.ignoresSafeArea())
            .navigationTitle(displayFilename)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        tearDownPlayer()
                        dismiss()
                    }
                }
                if canShowToolbarActions {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        Button {
                            Task { await openSystemQuickLook() }
                        } label: {
                            if isDownloadingFile {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "doc.viewfinder")
                            }
                        }
                        .accessibilityLabel("系统预览")
                        .disabled(isDownloadingFile)

                        Button {
                            Task { await shareOrSaveFile() }
                        } label: {
                            Image(systemName: "square.and.arrow.up")
                        }
                        .accessibilityLabel("系统预览与分享")
                        .disabled(isDownloadingFile)
                    }
                }
            }
            .task(id: "\(request.id)|\(reloadToken)") {
                await loadPreview()
            }
            .onDisappear {
                tearDownPlayer()
                cleanupDownloadedTempFile()
            }
            .sheet(isPresented: $showFullQuickLook) {
                if let fileURL = downloadedFileURL {
                    ArtifactFullQuickLookModal(fileURL: fileURL, title: displayFilename)
                }
            }
        }
        .hubArtifactPreviewHost(coordinator: coordinator, preferredCwd: resolvedRequest.cwd)
    }

    private var metadataHeaderBar: some View {
        HStack(spacing: 8) {
            Image(systemName: iconNameForArtifact)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(HubTheme.accent)

            VStack(alignment: .leading, spacing: 2) {
                Text(resolvedRequest.path)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(HubTheme.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)

                HStack(spacing: 6) {
                    if !formattedSize.isEmpty {
                        Text(formattedSize)
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                    if !contentType.isEmpty {
                        Text(contentType)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(HubTheme.textTertiary)
                    }
                }
            }

            Spacer(minLength: 6)

            Button {
                UIPasteboard.general.string = resolvedRequest.path
                coordinator.triggerHaptic(.light)
                coordinator.showToast("已复制文件路径")
            } label: {
                Label("复制路径", systemImage: "doc.on.doc")
                    .labelStyle(.iconOnly)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(HubTheme.textSecondary)
                    .padding(6)
                    .background(Circle().fill(HubTheme.surfaceElevated))
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(HubTheme.surface)
    }

    @ViewBuilder
    private var contentBody: some View {
        switch mode {
        case .loading:
            VStack(spacing: 12) {
                ProgressView()
                    .controlSize(.large)
                Text("正在准备预览…")
                    .font(.system(size: 13.5))
                    .foregroundStyle(HubTheme.textSecondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

        case let .error(title, detail):
            VStack(spacing: 14) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 34))
                    .foregroundStyle(HubTheme.warn)
                Text(title)
                    .font(.system(size: 16, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .multilineTextAlignment(.center)
                Text(detail)
                    .font(.system(size: 13))
                    .foregroundStyle(HubTheme.textSecondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                HStack(spacing: 10) {
                    Button {
                        reloadToken &+= 1
                    } label: {
                        Label("重试", systemImage: "arrow.clockwise")
                            .font(.system(size: 13.5, weight: .semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.accent)

                    Button {
                        UIPasteboard.general.string = resolvedRequest.path
                        coordinator.showToast("已复制文件路径")
                    } label: {
                        Label("复制路径", systemImage: "doc.on.doc")
                            .font(.system(size: 13.5, weight: .semibold))
                    }
                    .buttonStyle(.bordered)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, maxHeight: .infinity)

        case let .streamingMedia(isAudioOnly):
            VStack(spacing: 0) {
                if let activePlayer = player {
                    ZStack {
                        Color.black
                        ArtifactAVPlayerView(player: activePlayer)
                        if isAudioOnly {
                            VStack(spacing: 10) {
                                Image(systemName: "waveform.circle.fill")
                                    .font(.system(size: 52))
                                    .foregroundStyle(HubTheme.accent)
                                Text(displayFilename)
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.center)
                                    .padding(.horizontal, 24)
                            }
                            .allowsHitTesting(false)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ProgressView("正在连接媒体流…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }

                HStack(spacing: 12) {
                    Button {
                        Task { await openSystemQuickLook() }
                    } label: {
                        Label("系统预览", systemImage: "play.rectangle")
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isDownloadingFile)

                    Spacer()

                    Button {
                        Task { await shareOrSaveFile() }
                    } label: {
                        Label(isDownloadingFile ? "正在下载…" : "存储到“文件” / 分享", systemImage: "square.and.arrow.up")
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(HubTheme.accent)
                    .disabled(isDownloadingFile)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(HubTheme.surface)
            }

        case let .pdf(fileURL):
            ArtifactPDFKitView(fileURL: fileURL)
                .frame(maxWidth: .infinity, maxHeight: .infinity)

        case let .image(uiImage):
            ArtifactZoomableImageView(image: uiImage)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.black.opacity(0.92))

        case let .text(content, truncated, isMarkdown, isEmpty):
            if isEmpty {
                ContentUnavailableView("文件为空", systemImage: "doc", description: Text("文件大小为 0 字节。"))
            } else {
                VStack(spacing: 0) {
                    textActionToolbar(textToCopy: content, truncated: truncated, showSubmodeToggle: isMarkdown)
                    Divider().overlay(HubTheme.border)
                    if isMarkdown && submode == .rendered {
                        ScrollView {
                            RichMarkdownView(
                                text: content,
                                sourceLabel: displayFilename,
                                messageId: "artifact-md-\(resolvedRequest.id)",
                                allowPartialQuote: false,
                                loadImage: { path in await coordinator.loadAuthenticatedMediaData(path: path) }
                            )
                            .padding(16)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    } else {
                        monospacedCodeScrollView(content)
                    }
                }
            }

        case let .html(fileURL, sourceText, truncated):
            VStack(spacing: 0) {
                textActionToolbar(
                    textToCopy: sourceText,
                    truncated: truncated,
                    showSubmodeToggle: fileURL != nil
                )
                Divider().overlay(HubTheme.border)
                if submode == .rendered, let fileURL {
                    ArtifactEmbeddedQuickLookView(fileURL: fileURL)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    monospacedCodeScrollView(sourceText)
                }
            }

        case let .embeddedQuickLook(fileURL):
            VStack(spacing: 0) {
                ArtifactEmbeddedQuickLookView(fileURL: fileURL)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                Divider().overlay(HubTheme.border)
                HStack(spacing: 12) {
                    Button {
                        showFullQuickLook = true
                    } label: {
                        Label("全屏预览", systemImage: "arrow.up.left.and.arrow.down.right")
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)

                    Spacer()

                    Button {
                        Task { await shareOrSaveFile() }
                    } label: {
                        Label("存储到“文件” / 分享", systemImage: "square.and.arrow.up")
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(HubTheme.accent)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(HubTheme.surface)
            }

        case let .downloadCard(subtitle):
            VStack(spacing: 16) {
                Image(systemName: iconNameForArtifact)
                    .font(.system(size: 46, weight: .medium))
                    .foregroundStyle(HubTheme.accent)

                Text(displayFilename)
                    .font(.system(size: 17, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 20)

                if !formattedSize.isEmpty {
                    HubPillTag(formattedSize, color: HubTheme.textSecondary, icon: "internaldrive")
                }

                Text(subtitle)
                    .font(.system(size: 13))
                    .foregroundStyle(HubTheme.textSecondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)

                VStack(spacing: 10) {
                    Button {
                        Task { await openSystemQuickLook() }
                    } label: {
                        HStack(spacing: 6) {
                            if isDownloadingFile {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "doc.viewfinder")
                            }
                            Text(isDownloadingFile ? "正在下载文件…" : "系统预览 (QuickLook)")
                        }
                        .font(.system(size: 14, weight: .bold))
                        .frame(maxWidth: 260)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(HubTheme.accent)
                    .disabled(isDownloadingFile)

                    Button {
                        Task { await shareOrSaveFile() }
                    } label: {
                        Label("存储到“文件” / 用其他应用打开", systemImage: "square.and.arrow.up")
                            .font(.system(size: 13.5, weight: .semibold))
                            .frame(maxWidth: 260)
                    }
                    .buttonStyle(.bordered)
                    .disabled(isDownloadingFile)
                }
                .padding(.top, 4)
            }
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func textActionToolbar(textToCopy: String, truncated: Bool, showSubmodeToggle: Bool) -> some View {
        HStack(spacing: 10) {
            if showSubmodeToggle {
                Picker("视图", selection: $submode) {
                    ForEach(RichPreviewSubmode.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 150)
            }

            if truncated {
                Text("仅显示前 256 KiB")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(HubTheme.warn)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            Button {
                UIPasteboard.general.string = textToCopy
                coordinator.triggerHaptic(.light)
                coordinator.showToast("已复制文件内容")
            } label: {
                Label("复制内容", systemImage: "doc.on.doc")
                    .font(.system(size: 12, weight: .semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(HubTheme.surfaceSubtle)
    }

    private func monospacedCodeScrollView(_ text: String) -> some View {
        ScrollView(.vertical) {
            SelectableQuoteTextView(
                text: text,
                sourceLabel: displayFilename,
                messageId: "artifact-src-\(resolvedRequest.id)",
                isMonospace: true,
                renderInlineMarkdown: false,
                fontSize: 12.5,
                textColor: UIColor(HubTheme.textPrimary),
                lineSpacing: 3,
                preserveHorizontalScrollWidth: false,
                enableQuoteAction: false
            )
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var iconNameForArtifact: String {
        let ext = fileExtension
        if contentType.hasPrefix("video/") || ["mp4", "m4v", "mov", "webm", "ogv", "mkv", "avi"].contains(ext) {
            return "film.fill"
        }
        if contentType.hasPrefix("audio/") || ["mp3", "m4a", "wav", "ogg", "opus", "flac"].contains(ext) {
            return "waveform"
        }
        if contentType == "application/pdf" || ext == "pdf" {
            return "doc.richtext.fill"
        }
        if contentType.hasPrefix("image/") || HubArtifactReference.imageExtensions.contains(ext) {
            return "photo.fill"
        }
        if ["xls", "xlsx", "ods", "csv", "tsv"].contains(ext) {
            return "tablecells.fill"
        }
        if ["doc", "docx", "odt", "rtf"].contains(ext) {
            return "doc.text.fill"
        }
        if ["ppt", "pptx", "odp"].contains(ext) {
            return "rectangle.on.rectangle.angled"
        }
        if ["zip", "gz", "tar", "7z"].contains(ext) {
            return "archivebox.fill"
        }
        if contentType == "text/html" || ext == "html" || ext == "htm" {
            return "globe"
        }
        return "doc.fill"
    }

    // MARK: Loading & Streaming Pipeline

    private func loadPreview() async {
        tearDownPlayer()
        mode = .loading
        let effective = coordinator.resolveArtifactPreviewCwd(request)
        resolvedRequest = effective
        displayFilename = effective.filename

        do {
            let head = try await coordinator.apiClient.headArtifact(
                endpoint: coordinator.activeEndpoint,
                path: effective.path,
                cwd: effective.cwd
            )
            if head.statusCode == 401 {
                mode = .error(
                    title: "登录状态已失效",
                    detail: "请打开控制中心重新登录后再预览此文件。"
                )
                return
            }
            if !(200..<300).contains(head.statusCode) {
                mode = Self.errorMode(forStatus: head.statusCode)
                return
            }

            contentType = head.contentType
            contentLength = head.contentLength
            if !head.filename.isEmpty {
                displayFilename = head.filename
            }

            let ext = fileExtension
            let mime = head.contentType

            // 1. Video / Audio
            let avStreamingExts: Set<String> = ["mp4", "m4v", "mov", "mp3", "m4a", "wav", "flac"]
            let isAVStreamingMime = mime == "video/mp4"
                || mime == "video/quicktime"
                || mime == "audio/mpeg"
                || mime == "audio/mp4"
                || mime == "audio/wav"
                || mime == "audio/flac"
            if avStreamingExts.contains(ext) || isAVStreamingMime {
                try await startAuthenticatedAVPlayer(
                    for: effective,
                    isAudioOnly: mime.hasPrefix("audio/") || ["mp3", "m4a", "wav", "flac"].contains(ext)
                )
                return
            }

            if mime.hasPrefix("video/") || mime.hasPrefix("audio/") || ["webm", "ogv", "ogg", "opus", "mkv", "avi"].contains(ext) {
                mode = .downloadCard(subtitle: "当前音视频封装格式需要调用系统预览或第三方播放器打开。")
                return
            }

            // 2. PDF
            if mime == "application/pdf" || ext == "pdf" {
                let localURL = try await ensureDownloadedFile()
                mode = .pdf(localURL)
                return
            }

            // 3. Images
            if mime.hasPrefix("image/") || HubArtifactReference.imageExtensions.contains(ext) {
                let localURL = try await ensureDownloadedFile()
                if let uiImage = UIImage(contentsOfFile: localURL.path) {
                    mode = .image(uiImage)
                } else {
                    mode = .embeddedQuickLook(localURL)
                }
                return
            }

            // 4. HTML (Sandboxed QuickLook + Source view)
            if mime == "text/html" || ext == "html" || ext == "htm" {
                let rangeResult = try await coordinator.apiClient.fetchArtifactRange(
                    endpoint: coordinator.activeEndpoint,
                    path: effective.path,
                    cwd: effective.cwd,
                    maxBytes: 262_144
                )
                let htmlSource = String(decoding: rangeResult.data, as: UTF8.self)
                let localURL = try? await ensureDownloadedFile()
                submode = localURL != nil ? .rendered : .source
                mode = .html(
                    fileURL: localURL,
                    sourceText: htmlSource,
                    truncated: rangeResult.truncated || head.contentLength > 262_144
                )
                return
            }

            // 5. Text / Code / Markdown / CSV / JSON / Logs
            if mime.hasPrefix("text/") {
                if head.contentLength == 0 {
                    mode = .text(content: "", truncated: false, isMarkdown: false, isEmpty: true)
                    return
                }
                let rangeResult = try await coordinator.apiClient.fetchArtifactRange(
                    endpoint: coordinator.activeEndpoint,
                    path: effective.path,
                    cwd: effective.cwd,
                    maxBytes: 262_144
                )
                let text = String(decoding: rangeResult.data, as: UTF8.self)
                let isMD = ext == "md" || ext == "markdown"
                submode = .rendered
                mode = .text(
                    content: text,
                    truncated: rangeResult.truncated || head.contentLength > 262_144,
                    isMarkdown: isMD,
                    isEmpty: text.isEmpty && head.contentLength == 0
                )
                return
            }

            // 6. Native QuickLook Office Documents (Word / Excel / PowerPoint / RTF)
            let quickLookOfficeExts: Set<String> = ["doc", "docx", "xls", "xlsx", "ppt", "pptx", "rtf"]
            if quickLookOfficeExts.contains(ext) && (head.contentLength <= 80 * 1024 * 1024) {
                let localURL = try await ensureDownloadedFile()
                mode = .embeddedQuickLook(localURL)
                return
            }

            // 7. Archives / Large Office / Other Binary Files
            mode = .downloadCard(subtitle: "点击下方按钮可使用 iOS 系统 QuickLook 预览，或存储到“文件”及分享到其他应用。")
        } catch HubAPIError.unauthorized {
            mode = .error(
                title: "登录状态已失效",
                detail: "请打开控制中心重新登录后再预览此文件。"
            )
        } catch let HubAPIError.httpStatus(code, serverMessage) {
            let fallback = Self.errorMode(forStatus: code)
            if !serverMessage.isEmpty, case let .error(title, _) = fallback {
                mode = .error(title: title, detail: serverMessage)
            } else {
                mode = fallback
            }
        } catch is CancellationError {
            return
        } catch {
            mode = .error(
                title: "无法加载文件预览",
                detail: error.localizedDescription
            )
        }
    }

    private func startAuthenticatedAVPlayer(for req: HubArtifactPreviewRequest, isAudioOnly: Bool) async throws {
        let streamURL = try coordinator.apiClient.buildArtifactURL(
            endpoint: coordinator.activeEndpoint,
            path: req.path,
            cwd: req.cwd,
            download: false
        )
        let cookies = await coordinator.apiClient.cookies(for: streamURL)
        var assetOptions: [String: Any] = [:]
        if !cookies.isEmpty {
            assetOptions[AVURLAssetHTTPCookiesKey] = cookies
            let headerFields = HTTPCookie.requestHeaderFields(with: cookies)
            if !headerFields.isEmpty {
                assetOptions["AVURLAssetHTTPHeaderFieldsKey"] = headerFields
            }
        }

        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback, options: [])
        try? AVAudioSession.sharedInstance().setActive(true, options: [])

        let asset = AVURLAsset(url: streamURL, options: assetOptions.isEmpty ? nil : assetOptions)
        let item = AVPlayerItem(asset: asset)
        let avPlayer = AVPlayer(playerItem: item)
        self.player = avPlayer
        self.mode = .streamingMedia(isAudioOnly: isAudioOnly)

        playerStatusCancellable = item.publisher(for: \.status)
            .receive(on: RunLoop.main)
            .sink { status in
                if status == .failed {
                    tearDownPlayer()
                    mode = .downloadCard(subtitle: "当前视频编码无法直接流式解码，可点击下方使用系统预览或存储/分享到第三方播放器打开。")
                }
            }
        avPlayer.play()
    }

    private func tearDownPlayer() {
        playerStatusCancellable?.cancel()
        playerStatusCancellable = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
    }

    private func ensureDownloadedFile() async throws -> URL {
        if let existing = downloadedFileURL, FileManager.default.fileExists(atPath: existing.path) {
            return existing
        }
        isDownloadingFile = true
        defer { isDownloadingFile = false }
        let fileURL = try await coordinator.apiClient.downloadArtifactToTempFile(
            endpoint: coordinator.activeEndpoint,
            path: resolvedRequest.path,
            cwd: resolvedRequest.cwd,
            suggestedFilename: displayFilename
        )
        downloadedFileURL = fileURL
        return fileURL
    }

    private func cleanupDownloadedTempFile() {
        guard let url = downloadedFileURL else { return }
        downloadedFileURL = nil
        let parentDir = url.deletingLastPathComponent()
        if parentDir.lastPathComponent.count == 36,
           parentDir.deletingLastPathComponent().lastPathComponent == "HarnessHubArtifacts" {
            try? FileManager.default.removeItem(at: parentDir)
        } else {
            try? FileManager.default.removeItem(at: url)
        }
    }

    private func openSystemQuickLook() async {
        do {
            _ = try await ensureDownloadedFile()
            player?.pause()
            showFullQuickLook = true
        } catch {
            coordinator.showToast("下载预览文件失败：\(error.localizedDescription)", isError: true)
        }
    }

    private func shareOrSaveFile() async {
        do {
            let fileURL = try await ensureDownloadedFile()
            player?.pause()
            presentSystemShareSheet(fileURL: fileURL)
        } catch {
            coordinator.showToast("下载文件失败：\(error.localizedDescription)", isError: true)
        }
    }

    private func presentSystemShareSheet(fileURL: URL) {
        guard let scene = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive })
            ?? UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first,
              let rootVC = scene.keyWindow?.rootViewController else {
            return
        }
        var topVC = rootVC
        while let presented = topVC.presentedViewController {
            topVC = presented
        }
        let activityVC = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
        if let popover = activityVC.popoverPresentationController {
            popover.sourceView = topVC.view
            popover.sourceRect = CGRect(x: max(16, topVC.view.bounds.maxX - 44), y: 56, width: 1, height: 1)
            popover.permittedArrowDirections = [.up, .any]
        }
        topVC.present(activityVC, animated: true)
    }

    private static func errorMode(forStatus status: Int) -> ArtifactPreviewRenderMode {
        switch status {
        case 400:
            return .error(title: "文件路径无效", detail: "文件路径无效，或缺少会话工作目录。")
        case 401:
            return .error(title: "登录已失效", detail: "请重新登录后再试。")
        case 403:
            return .error(title: "无权预览此文件", detail: "当前文件不在允许预览的目录内，或没有读取权限。")
        case 404:
            return .error(title: "找不到这个文件", detail: "文件可能已移动，或仍在生成任务所在的设备上。")
        case 415:
            return .error(title: "不支持的文件格式", detail: "此文件格式暂不受支持。")
        default:
            return .error(title: "读取文件失败", detail: "服务器返回 HTTP \(status)。")
        }
    }
}

// MARK: - Native AVKit / PDFKit / Zoomable Image / QuickLook Wrappers

private struct ArtifactAVPlayerView: UIViewControllerRepresentable {
    let player: AVPlayer

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        controller.showsPlaybackControls = true
        controller.allowsPictureInPicturePlayback = true
        return controller
    }

    func updateUIViewController(_ uiViewController: AVPlayerViewController, context: Context) {
        if uiViewController.player !== player {
            uiViewController.player = player
        }
    }

    static func dismantleUIViewController(_ uiViewController: AVPlayerViewController, coordinator: ()) {
        uiViewController.player?.pause()
        uiViewController.player = nil
    }
}

private struct ArtifactPDFKitView: UIViewRepresentable {
    let fileURL: URL

    func makeUIView(context: Context) -> PDFView {
        let pdfView = PDFView()
        pdfView.autoScales = true
        pdfView.displayMode = .singlePageContinuous
        pdfView.displayDirection = .vertical
        pdfView.backgroundColor = .secondarySystemBackground
        pdfView.document = PDFDocument(url: fileURL)
        return pdfView
    }

    func updateUIView(_ uiView: PDFView, context: Context) {
        if uiView.document?.documentURL != fileURL {
            uiView.document = PDFDocument(url: fileURL)
            uiView.autoScales = true
        }
    }
}

private struct ArtifactZoomableImageView: UIViewRepresentable {
    let image: UIImage

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> UIScrollView {
        let scrollView = UIScrollView()
        scrollView.delegate = context.coordinator
        scrollView.minimumZoomScale = 1.0
        scrollView.maximumZoomScale = 5.0
        scrollView.bouncesZoom = true
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.showsVerticalScrollIndicator = false
        scrollView.backgroundColor = .clear

        let imageView = UIImageView(image: image)
        imageView.contentMode = .scaleAspectFit
        imageView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.addSubview(imageView)
        context.coordinator.imageView = imageView

        NSLayoutConstraint.activate([
            imageView.widthAnchor.constraint(equalTo: scrollView.frameLayoutGuide.widthAnchor),
            imageView.heightAnchor.constraint(equalTo: scrollView.frameLayoutGuide.heightAnchor),
            imageView.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor),
            imageView.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor),
            imageView.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor),
            imageView.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor),
        ])

        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        scrollView.addGestureRecognizer(doubleTap)
        return scrollView
    }

    func updateUIView(_ uiView: UIScrollView, context: Context) {
        if context.coordinator.imageView?.image !== image {
            uiView.zoomScale = 1.0
            context.coordinator.imageView?.image = image
        }
    }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        weak var imageView: UIImageView?

        func viewForZooming(in scrollView: UIScrollView) -> UIView? {
            imageView
        }

        @objc func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
            guard let scrollView = gesture.view as? UIScrollView else { return }
            if scrollView.zoomScale > 1.05 {
                scrollView.setZoomScale(1.0, animated: true)
            } else {
                let point = gesture.location(in: imageView)
                let zoomRect = CGRect(
                    x: point.x - scrollView.bounds.width / 5.0,
                    y: point.y - scrollView.bounds.height / 5.0,
                    width: scrollView.bounds.width / 2.5,
                    height: scrollView.bounds.height / 2.5
                )
                scrollView.zoom(to: zoomRect, animated: true)
            }
        }
    }
}

private struct ArtifactEmbeddedQuickLookView: UIViewControllerRepresentable {
    let fileURL: URL

    func makeCoordinator() -> Coordinator {
        Coordinator(fileURL: fileURL)
    }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: QLPreviewController, context: Context) {
        if context.coordinator.fileURL != fileURL {
            context.coordinator.fileURL = fileURL
            uiViewController.reloadData()
        }
    }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var fileURL: URL

        init(fileURL: URL) {
            self.fileURL = fileURL
        }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
            1
        }

        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
            fileURL as NSURL
        }
    }
}

private struct ArtifactFullQuickLookModal: View {
    let fileURL: URL
    let title: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ArtifactEmbeddedQuickLookView(fileURL: fileURL)
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("完成") { dismiss() }
                    }
                }
        }
    }
}
#endif

