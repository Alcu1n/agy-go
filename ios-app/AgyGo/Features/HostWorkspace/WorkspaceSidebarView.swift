import SwiftUI

public struct WorkspaceSidebarView: View {
    @Bindable var store: AgyAppStore
    @State private var isRefreshing = false
    @State private var isShowingArchivedSection = false

    public var body: some View {
        VStack(spacing: 0) {
            hostHeader
            searchAndFilterBar

            Divider()
                .overlay(AgyTheme.hairline)
                .padding(.top, 8)

            // True Desktop Antigravity 2.0 Project Folder Tree -> Conversations
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 6) {
                    if store.projects.isEmpty {
                        emptyProjectsView
                    } else {
                        ForEach(store.projects) { project in
                            projectFolderSection(project)
                        }

                        if !store.archivedConversations.isEmpty {
                            archivedConversationsSection
                                .padding(.top, 8)
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 10)
            }
            .refreshable {
                await refreshAll()
            }

            Divider().overlay(AgyTheme.hairline)
            SidebarQuotaFooterView(store: store)
            footerStatusBar
        }
        .background(AgyTheme.sidebarBackground)
        .task {
            await store.refreshAccountQuota(force: false)
        }
    }

    // MARK: - Top Host Identity Header

    private var hostHeader: some View {
        HStack(spacing: 10) {
            Menu {
                Section("已配对开发机") {
                    ForEach(store.hosts) { host in
                        Button {
                            Task { await store.connect(to: host) }
                        } label: {
                            Label(
                                host.hostName,
                                systemImage: host.hostId == store.activeHost?.hostId ? "checkmark.circle.fill" : "desktopcomputer"
                            )
                        }
                    }
                }
                Divider()
                Button {
                    store.isShowingPairingSheet = true
                } label: {
                    Label("配对新 Antigravity 宿主机...", systemImage: "qrcode.viewfinder")
                }
                Button {
                    Task { await refreshAll() }
                } label: {
                    Label("立即同步桌面项目与对话", systemImage: "arrow.clockwise")
                }
            } label: {
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(AgyTheme.elevatedSurface)
                            .frame(width: 34, height: 34)
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(AgyTheme.hairline, lineWidth: 0.8)
                            )
                        AgyMarkGlyph(size: 18, tint: AgyTheme.accent)
                    }

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 5) {
                            Text(store.activeHost?.hostName ?? "Agy Go")
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(AgyTheme.subtleText)
                        }

                        HStack(spacing: 5) {
                            Circle()
                                .fill(store.transport.status.isConnected ? AgyTheme.success : AgyTheme.danger)
                                .frame(width: 6, height: 6)
                            Text(hostSubtitle)
                                .font(AgyTheme.monoSmall)
                                .monospacedDigit()
                                .foregroundStyle(AgyTheme.subtleText)
                                .lineLimit(1)
                        }
                    }
                }
            }
            .buttonStyle(.plain)

            Spacer(minLength: 4)

            HStack(spacing: 6) {
                Button {
                    Task { await refreshAll() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(AgyTheme.subtleText)
                        .rotationEffect(.degrees(isRefreshing ? 360 : 0))
                        .animation(isRefreshing ? .linear(duration: 0.7).repeatForever(autoreverses: false) : .default, value: isRefreshing)
                        .frame(width: 32, height: 32)
                        .background(AgyTheme.elevatedSurface.opacity(0.75), in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("同步桌面端")

                Button {
                    store.isShowingSettingsSheet = true
                    AgyHaptics.lightTap()
                } label: {
                    Image(systemName: "slider.horizontal.3")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(AgyTheme.subtleText)
                        .frame(width: 32, height: 32)
                        .background(AgyTheme.elevatedSurface.opacity(0.75), in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("宿主机设置")
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 14)
        .padding(.bottom, 10)
    }

    private var hostSubtitle: String {
        guard store.transport.status.isConnected else { return "离线 · 点击重连" }
        let rtt = store.transport.status.rttMs.map { " \($0)ms" } ?? ""
        return "\(store.transport.status.track.badgeTitle)\(rtt)"
    }

    // MARK: - Search & Active Filter

    private var searchAndFilterBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(AgyTheme.subtleText)
                TextField("搜索项目或对话...", text: $store.searchQuery)
                    .font(.system(size: 13.5))
                    .textInputAutocapitalization(.never)
                if !store.searchQuery.isEmpty {
                    Button {
                        store.searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(AgyTheme.subtleText)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 36)
            .background(AgyTheme.elevatedSurface.opacity(0.85), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(AgyTheme.hairline, lineWidth: 0.7)
            )

            Button {
                withAnimation(.snappy(duration: 0.2)) {
                    store.filterRunningOnly.toggle()
                }
                AgyHaptics.selection()
            } label: {
                Image(systemName: store.filterRunningOnly ? "bolt.fill" : "bolt")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(store.filterRunningOnly ? .white : AgyTheme.subtleText)
                    .frame(width: 36, height: 36)
                    .background(
                        store.filterRunningOnly ? AgyTheme.accent : AgyTheme.elevatedSurface.opacity(0.85),
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(store.filterRunningOnly ? Color.clear : AgyTheme.hairline, lineWidth: 0.7)
                    )
            }
            .buttonStyle(.plain)
            .accessibilityLabel("仅显示运行中会话")
        }
        .padding(.horizontal, 14)
    }

    // MARK: - Project Folder Tree Section

    @ViewBuilder
    private func projectFolderSection(_ project: ProjectItem) -> some View {
        let projectConvs = store.conversations(in: project.id)
        let isExpanded = store.expandedProjectIds.contains(project.id) || !store.searchQuery.isEmpty
        let isScratchpad = project.id == "outside-of-project" || project.rootPath.isEmpty
        let isActiveProject = store.activeProjectId == project.id

        VStack(alignment: .leading, spacing: 2) {
            // Project Folder Header Row
            HStack(spacing: 7) {
                Button {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                        store.toggleProjectExpanded(project.id)
                    }
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(AgyTheme.subtleText)
                            .rotationEffect(.degrees(isExpanded ? 90 : 0))
                            .frame(width: 12)

                        Image(systemName: isScratchpad ? "tray.full.fill" : (isExpanded ? "folder.fill" : "folder"))
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(isActiveProject ? AgyTheme.accent : AgyTheme.subtleText)
                            .frame(width: 18)

                        Text(project.name)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(isActiveProject ? Color.primary : Color.primary.opacity(0.86))
                            .lineLimit(1)

                        if !isScratchpad && !project.gitBranch.isEmpty && project.gitBranch != "folder" {
                            Text(project.gitBranch)
                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                .foregroundStyle(AgyTheme.subtleText)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(AgyTheme.elevatedSurface, in: Capsule())
                                .lineLimit(1)
                        }

                        if project.dirtyFileCount > 0 {
                            Text("\(project.dirtyFileCount)")
                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(AgyTheme.warning)
                        }

                        Spacer(minLength: 2)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                // Quick New Conversation directly inside this Project Folder (instant draft -> native desktop sync on send)
                Button {
                    store.beginNewConversationDraft(in: project.id)
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(AgyTheme.subtleText)
                        .frame(width: 28, height: 28)
                        .background(AgyTheme.elevatedSurface.opacity(0.6), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("在 \(project.name) 中新建对话")
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(
                isActiveProject ? AgyTheme.elevatedSurface.opacity(0.45) : Color.clear,
                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )

            // Conversations inside Project Folder (with subtle hierarchy thread line)
            if isExpanded {
                if projectConvs.isEmpty {
                    Text(store.filterRunningOnly ? "无运行中对话" : "点击右侧 + 发起对话")
                        .font(.system(size: 12))
                        .foregroundStyle(AgyTheme.subtleText)
                        .padding(.leading, 36)
                        .padding(.vertical, 6)
                } else {
                    HStack(alignment: .top, spacing: 0) {
                        Rectangle()
                            .fill(AgyTheme.hairline)
                            .frame(width: 1)
                            .padding(.leading, 18)
                            .padding(.vertical, 4)

                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(projectConvs) { conv in
                                conversationRow(conv)
                            }
                        }
                        .padding(.leading, 10)
                    }
                    .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }
        }
    }

    private func conversationRow(_ conv: ConversationItem) -> some View {
        let isSelected = store.activeConversationId == conv.id
        return Button {
            AgyHaptics.selection()
            Task { await store.selectConversation(conv.id, startStream: true) }
        } label: {
            HStack(spacing: 8) {
                statusDot(conv.runState)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 4) {
                        if conv.pinned {
                            Image(systemName: "pin.fill")
                                .font(.system(size: 9))
                                .foregroundStyle(AgyTheme.accent)
                        }
                        Text(conv.title)
                            .font(.system(size: 13.5, weight: isSelected ? .semibold : .regular))
                            .foregroundStyle(isSelected ? Color.primary : Color.primary.opacity(0.84))
                            .lineLimit(1)
                        if conv.desktopRelayActive == true {
                            Image(systemName: "bolt.horizontal.fill")
                                .font(.system(size: 8.5, weight: .semibold))
                                .foregroundStyle(AgyTheme.success)
                        } else if conv.desktopLocked == true {
                            Image(systemName: "desktopcomputer")
                                .font(.system(size: 8.5))
                                .foregroundStyle(AgyTheme.subtleText.opacity(0.75))
                        }
                    }

                    if !conv.summary.isEmpty && isSelected {
                        Text(conv.summary)
                            .font(.system(size: 11.5))
                            .foregroundStyle(AgyTheme.subtleText)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                Text(RelativeTimeFormatter.compact(fromMs: conv.updatedAtMs))
                    .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(AgyTheme.subtleText.opacity(0.8))
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8.5)
            .background(
                isSelected
                    ? AgyTheme.accent.opacity(0.14)
                    : Color.clear,
                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(isSelected ? AgyTheme.accent.opacity(0.28) : Color.clear, lineWidth: 0.8)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button {
                Task { await store.togglePinConversation(conv) }
            } label: {
                Label(conv.pinned ? "取消置顶" : "置顶对话", systemImage: conv.pinned ? "pin.slash" : "pin")
            }
            Button {
                Task { await store.toggleStarConversation(conv) }
            } label: {
                Label(conv.starred ? "取消星标" : "加星标", systemImage: conv.starred ? "star.slash" : "star")
            }
            Button {
                Task { await store.toggleArchiveConversation(conv) }
            } label: {
                Label(
                    conv.archived ? "取消归档" : "归档对话",
                    systemImage: conv.archived ? "tray.and.arrow.up" : "archivebox"
                )
            }
            Divider()
            Button(role: .destructive) {
                Task { await store.deleteConversation(conv) }
            } label: {
                Label("删除对话", systemImage: "trash")
            }
        }
    }

    @ViewBuilder
    private func statusDot(_ state: RunState) -> some View {
        switch state {
        case .running:
            Circle()
                .fill(AgyTheme.accent)
                .frame(width: 7, height: 7)
                .shadow(color: AgyTheme.accent.opacity(0.6), radius: 3)
        case .waitingApproval, .waitingAnswer:
            Circle()
                .fill(AgyTheme.warning)
                .frame(width: 7, height: 7)
        case .error:
            Circle()
                .fill(AgyTheme.danger)
                .frame(width: 7, height: 7)
        default:
            Circle()
                .fill(AgyTheme.subtleText.opacity(0.32))
                .frame(width: 5.5, height: 5.5)
        }
    }

    private var emptyProjectsView: some View {
        VStack(spacing: 12) {
            Image(systemName: "folder.badge.questionmark")
                .font(.system(size: 26))
                .foregroundStyle(AgyTheme.subtleText)
            Text("暂无同步的桌面项目")
                .font(.subheadline.weight(.medium))
            Button("配对宿主机") {
                store.isShowingPairingSheet = true
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(AgyTheme.accent)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 48)
    }

    private var archivedConversationsSection: some View {
        let archived = store.archivedConversations
        return VStack(alignment: .leading, spacing: 3) {
            Button {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                    isShowingArchivedSection.toggle()
                }
                AgyHaptics.selection()
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(AgyTheme.subtleText)
                        .rotationEffect(.degrees(isShowingArchivedSection ? 90 : 0))
                        .frame(width: 12)

                    Image(systemName: "archivebox.fill")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(AgyTheme.subtleText)
                        .frame(width: 18)

                    Text("已归档会话")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(AgyTheme.subtleText)

                    Text("\(archived.count)")
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(AgyTheme.subtleText)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(AgyTheme.elevatedSurface, in: Capsule())

                    Spacer()
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isShowingArchivedSection {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(archived) { conv in
                        HStack(spacing: 6) {
                            conversationRow(conv)
                                .opacity(0.82)

                            Button {
                                Task { await store.toggleArchiveConversation(conv) }
                            } label: {
                                Image(systemName: "tray.and.arrow.up")
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(AgyTheme.accent)
                                    .frame(width: 28, height: 28)
                                    .background(AgyTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("取消归档 \(conv.title)")
                        }
                    }
                }
                .padding(.leading, 18)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
    }

    private var footerStatusBar: some View {
        let activeCount = store.conversations.filter { !$0.archived }.count
        let archivedCount = store.conversations.filter(\.archived).count
        return HStack(spacing: 10) {
            Text("\(store.projects.count) 个项目 · \(activeCount) 个对话")
                .font(.system(size: 11, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(AgyTheme.subtleText)
            Spacer()
            if archivedCount > 0 {
                Button {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                        isShowingArchivedSection.toggle()
                    }
                    AgyHaptics.selection()
                } label: {
                    Label("\(archivedCount)", systemImage: "archivebox")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(isShowingArchivedSection ? AgyTheme.accent : AgyTheme.subtleText)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            isShowingArchivedSection ? AgyTheme.accent.opacity(0.14) : AgyTheme.elevatedSurface,
                            in: Capsule()
                        )
                }
                .buttonStyle(.plain)
            }
            if store.keepAwakeActive {
                Label("防休眠", systemImage: "cup.and.saucer.fill")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(AgyTheme.success)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private func refreshAll() async {
        isRefreshing = true
        if let host = store.activeHost {
            await store.connect(to: host)
        }
        await store.refreshAccountQuota(force: true)
        isRefreshing = false
    }
}
