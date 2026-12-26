#if os(iOS)
#if canImport(HarnessHubCore)
import HarnessHubCore
#endif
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
        if let opts = coordinator.modelOptionsByHarness[harness], !opts.isEmpty {
            return opts
        }
        let desc = descriptor(for: harness)
        if !desc.models.isEmpty {
            return desc.models
        }
        if let raw = coordinator.modelsByHarness[harness], !raw.isEmpty {
            return raw.map { HubModelOption(id: $0) }
        }
        return []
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
        case "codex", "copilot", "antigravity", "claude":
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
            HStack {
                Text("目标参数配置")
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(HubTheme.textPrimary)
                Spacer()
                HubHarnessBadge(targetHarness, compact: false)
            }

            if targetHarness == "openclaw" {
                optionPickerRow(title: "OpenClaw Agent") {
                    Picker("OpenClaw Agent", selection: $selectedAgentId) {
                        ForEach(availableOpenClawAgents) { ag in
                            Text(ag.name == ag.id ? ag.id : "\(ag.name) (\(ag.id))").tag(ag.id)
                        }
                    }
                    .pickerStyle(.menu)
                }
            }

            if targetHarness == "muse" {
                optionPickerRow(title: "Muse 任务形态") {
                    Picker("Muse 任务形态", selection: $selectedMuseMode) {
                        Text("默认 (chat)").tag("")
                        ForEach(museModeItems, id: \.id) { item in
                            Text(item.label).tag(item.id)
                        }
                    }
                    .pickerStyle(.menu)
                }
            }

            if !modelList.isEmpty {
                optionPickerRow(title: targetHarness == "openclaw" ? "覆盖模型" : "目标模型") {
                    Picker("目标模型", selection: $selectedModel) {
                        Text(desc.defaultModel.isEmpty ? "默认" : "默认 (\(desc.defaultModel))").tag("")
                        ForEach(modelList) { m in
                            Text(m.label).tag(m.id)
                        }
                    }
                    .pickerStyle(.menu)
                    .onChange(of: selectedModel) { _, _ in
                        if !selectedEffort.isEmpty && !efforts(for: targetHarness).contains(selectedEffort) {
                            selectedEffort = ""
                        }
                    }
                }
            }

            if !effortList.isEmpty {
                optionPickerRow(title: targetHarness == "openclaw" ? "思考档位" : "推理深度") {
                    Picker("推理深度", selection: $selectedEffort) {
                        Text("默认").tag("")
                        ForEach(effortList, id: \.self) { lv in
                            Text(lv).tag(lv)
                        }
                    }
                    .pickerStyle(.menu)
                }
            }

            if !permList.isEmpty {
                optionPickerRow(title: "权限预设") {
                    Picker("权限预设", selection: $selectedPermission) {
                        Text("默认 (\(permList.first ?? "auto"))").tag("")
                        ForEach(permList, id: \.self) { p in
                            Text(p).tag(p)
                        }
                    }
                    .pickerStyle(.menu)
                }
            }
        }
        .padding(12)
        .background(crossCardBackground)
    }

    private func optionPickerRow<Content: View>(title: String, @ViewBuilder content: () -> Content) -> some View {
        HStack {
            Text(title)
                .font(.system(size: 13))
                .foregroundStyle(HubTheme.textSecondary)
            Spacer()
            content()
                .tint(HubTheme.accent)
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
                    HubHarnessBadge(src.harness, compact: true)
                    Spacer()
                    if !src.model.isEmpty {
                        HubPillTag(src.model, color: HubTheme.textSecondary)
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
                    dismiss()
                    coordinator.showDiffSheet = true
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
                    dismiss()
                    coordinator.crossHarnessInitialTab = 0
                    coordinator.showCrossHarnessSheet = true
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
                    dismiss()
                    coordinator.crossHarnessInitialTab = 1
                    coordinator.showCrossHarnessSheet = true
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
                    dismiss()
                    coordinator.showLaunchpadSheet = true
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
#endif

