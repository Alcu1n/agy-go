import SwiftUI

/// Health-coded semantic color for quota rings: keeps the Monolith Craft palette restrained and legible at a glance.
public enum QuotaVisualStyle {
    public static func ringColor(for fraction: Double) -> Color {
        if fraction < 0.15 { return AgyTheme.danger }
        if fraction < 0.40 { return AgyTheme.warning }
        return AgyTheme.success
    }

    public static func groupAccent(for group: QuotaGroupItem) -> Color {
        if group.id == "third_party" || group.name.lowercased().contains("claude") || group.name.lowercased().contains("gpt") {
            return Color(red: 0.56, green: 0.45, blue: 0.96)
        }
        return AgyTheme.accent
    }

    public static func statusAccessibilityWord(for fraction: Double) -> String {
        if fraction < 0.15 { return "紧张" }
        if fraction < 0.40 { return "偏低" }
        return "充裕"
    }
}

/// Precision circular progress gauge used in both the compact sidebar dock and the full quota sheet.
public struct QuotaRingGauge: View {
    public let fraction: Double
    public let size: CGFloat
    public let lineWidth: CGFloat
    public var showsPercentSign: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    public init(
        fraction: Double,
        size: CGFloat = 34,
        lineWidth: CGFloat = 3.2,
        showsPercentSign: Bool = false
    ) {
        self.fraction = max(0, min(1, fraction))
        self.size = size
        self.lineWidth = lineWidth
        self.showsPercentSign = showsPercentSign
    }

    private var percentInt: Int {
        Int((fraction * 100.0).rounded())
    }

    private var tint: Color {
        QuotaVisualStyle.ringColor(for: fraction)
    }

    private var trackColor: Color {
        colorScheme == .dark
            ? Color.white.opacity(0.11)
            : Color.black.opacity(0.085)
    }

    public var body: some View {
        ZStack {
            Circle()
                .stroke(trackColor, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))

            if fraction > 0.002 {
                Circle()
                    .trim(from: 0, to: fraction)
                    .stroke(
                        tint,
                        style: StrokeStyle(lineWidth: lineWidth, lineCap: .round)
                    )
                    .rotationEffect(.degrees(-90))
                    .animation(
                        reduceMotion ? nil : .spring(response: 0.55, dampingFraction: 0.86),
                        value: fraction
                    )
            }

            HStack(alignment: .firstTextBaseline, spacing: 0.5) {
                Text("\(percentInt)")
                    .font(.system(size: showsPercentSign ? size * 0.275 : size * 0.30, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .contentTransition(.numericText())
                    .foregroundStyle(.primary)
                if showsPercentSign {
                    Text("%")
                        .font(.system(size: max(7.5, size * 0.16), weight: .semibold, design: .monospaced))
                        .foregroundStyle(AgyTheme.subtleText)
                }
            }
            .padding(.horizontal, lineWidth + 2)
            .minimumScaleFactor(0.72)
            .lineLimit(1)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Compact dual-ring account quota dock anchored at the bottom of the workspace sidebar.
public struct SidebarQuotaFooterView: View {
    @Bindable var store: AgyAppStore
    @State private var isShowingDetail = false

    @Environment(\.colorScheme) private var colorScheme

    private var activeGroup: QuotaGroupItem? {
        store.accountQuota?.preferredGroup(
            selectedId: store.selectedQuotaGroupId,
            activeModel: store.selectedModel
        )
    }

    public var body: some View {
        Group {
            if let quota = store.accountQuota, let group = activeGroup {
                loadedDock(quota: quota, group: group)
            } else if store.isLoadingQuota {
                loadingDock
            } else {
                unavailableDock
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 2)
        .sheet(isPresented: $isShowingDetail) {
            AccountQuotaDetailSheet(store: store)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }

    private func loadedDock(quota: AccountQuotaSummary, group: QuotaGroupItem) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                if quota.groups.count > 1 {
                    Button {
                        cycleGroup(in: quota.groups, current: group)
                    } label: {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(QuotaVisualStyle.groupAccent(for: group))
                                .frame(width: 5.5, height: 5.5)
                            Text(group.shortTitle)
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(.primary.opacity(0.9))
                                .lineLimit(1)
                            Image(systemName: "arrow.left.arrow.right")
                                .font(.system(size: 7.5, weight: .semibold))
                                .foregroundStyle(AgyTheme.subtleText)
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3.5)
                        .background(
                            AgyTheme.elevatedSurface.opacity(colorScheme == .dark ? 0.72 : 0.9),
                            in: Capsule()
                        )
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("切换配额模型组，当前 \(group.shortTitle)")
                } else {
                    Text(group.shortTitle)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.primary.opacity(0.88))
                        .lineLimit(1)
                }

                if let plan = quota.planName, !plan.isEmpty {
                    Text(plan)
                        .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(AgyTheme.accent)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 2)
                        .background(AgyTheme.accent.opacity(0.12), in: Capsule())
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if quota.stale || !store.transport.status.isConnected {
                    Text("缓存")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(AgyTheme.warning)
                }

                Button {
                    Task { await store.refreshAccountQuota(force: true) }
                    AgyHaptics.lightTap()
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(AgyTheme.subtleText)
                        .rotationEffect(.degrees(store.isLoadingQuota ? 360 : 0))
                        .animation(
                            store.isLoadingQuota ? .linear(duration: 0.7).repeatForever(autoreverses: false) : .default,
                            value: store.isLoadingQuota
                        )
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(store.isLoadingQuota)
                .accessibilityLabel("刷新账号配额")
            }

            Button {
                isShowingDetail = true
                AgyHaptics.lightTap()
            } label: {
                HStack(spacing: 10) {
                    if let fiveHour = group.fiveHourBucket {
                        compactGaugeCell(label: "5 小时", bucket: fiveHour, groupTitle: group.shortTitle)
                    }

                    if group.fiveHourBucket != nil && group.weeklyBucket != nil {
                        Rectangle()
                            .fill(AgyTheme.hairline)
                            .frame(width: 0.8, height: 28)
                    }

                    if let weekly = group.weeklyBucket {
                        compactGaugeCell(label: "周额度", bucket: weekly, groupTitle: group.shortTitle)
                    }
                }
                .frame(maxWidth: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("轻点查看所有模型组与详细重置时间")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(
            AgyTheme.elevatedSurface.opacity(colorScheme == .dark ? 0.36 : 0.62),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(AgyTheme.hairline, lineWidth: 0.7)
        )
    }

    private func compactGaugeCell(label: String, bucket: QuotaBucketItem, groupTitle: String) -> some View {
        let reset = bucket.compactResetLabel()
        return HStack(spacing: 8) {
            QuotaRingGauge(fraction: bucket.clampedFraction, size: 38, lineWidth: 3.1, showsPercentSign: true)

            VStack(alignment: .leading, spacing: 1.5) {
                Text(label)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(.primary.opacity(0.92))
                    .lineLimit(1)
                Text(reset)
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(AgyTheme.subtleText)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(groupTitle) \(label)")
        .accessibilityValue("剩余 \(bucket.remainingPercent)%，\(QuotaVisualStyle.statusAccessibilityWord(for: bucket.clampedFraction))，\(reset)")
    }

    private var loadingDock: some View {
        HStack(spacing: 12) {
            HStack(spacing: 8) {
                Circle()
                    .stroke(AgyTheme.hairline, lineWidth: 3)
                    .frame(width: 30, height: 30)
                VStack(alignment: .leading, spacing: 3) {
                    Text("5 小时")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(AgyTheme.subtleText)
                    Text("读取中…")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(AgyTheme.subtleText.opacity(0.7))
                }
            }
            Spacer()
            HStack(spacing: 8) {
                Circle()
                    .stroke(AgyTheme.hairline, lineWidth: 3)
                    .frame(width: 30, height: 30)
                VStack(alignment: .leading, spacing: 3) {
                    Text("周额度")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(AgyTheme.subtleText)
                    Text("读取中…")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(AgyTheme.subtleText.opacity(0.7))
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(
            AgyTheme.elevatedSurface.opacity(colorScheme == .dark ? 0.28 : 0.45),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(AgyTheme.hairline.opacity(0.7), lineWidth: 0.7)
        )
    }

    private var unavailableDock: some View {
        let message = store.transport.status.isConnected
            ? (store.quotaError ?? "暂未获取账号配额")
            : "连接宿主机后显示额度"

        return Button {
            if store.transport.status.isConnected {
                Task { await store.refreshAccountQuota(force: true) }
            } else {
                isShowingDetail = true
            }
            AgyHaptics.lightTap()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: store.transport.status.isConnected ? "chart.pie" : "wifi.slash")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(AgyTheme.subtleText)
                Text(message)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(AgyTheme.subtleText)
                    .lineLimit(1)
                Spacer()
                if store.transport.status.isConnected {
                    Text("重试")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(AgyTheme.accent)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 10)
            .background(
                AgyTheme.elevatedSurface.opacity(colorScheme == .dark ? 0.28 : 0.48),
                in: RoundedRectangle(cornerRadius: 13, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .strokeBorder(AgyTheme.hairline.opacity(0.75), lineWidth: 0.7)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func cycleGroup(in groups: [QuotaGroupItem], current: QuotaGroupItem) {
        guard let idx = groups.firstIndex(where: { $0.id == current.id }) else { return }
        let next = groups[(idx + 1) % groups.count]
        withAnimation(.spring(response: 0.35, dampingFraction: 0.85)) {
            store.selectedQuotaGroupId = next.id
        }
        AgyHaptics.selection()
    }
}

/// Full breakdown sheet showing all model groups, exact percentages, reset timestamps, and sanitized account info.
public struct AccountQuotaDetailSheet: View {
    @Bindable var store: AgyAppStore
    @Environment(\.dismiss) private var dismiss

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let quota = store.accountQuota {
                        accountHeader(quota)

                        ForEach(quota.groups) { group in
                            groupCard(group)
                        }

                        Text("同一模型组共享周额度与 5 小时滚动额度，消耗与 token 成本成正比。5 小时窗口用于平滑并发负载，周额度对应当前订阅层级。")
                            .font(.system(size: 12))
                            .foregroundStyle(AgyTheme.subtleText)
                            .lineSpacing(3.5)
                            .padding(.horizontal, 4)
                            .padding(.top, 2)
                    } else {
                        ContentUnavailableView(
                            store.isLoadingQuota ? "正在查询配额" : "暂无配额数据",
                            systemImage: "gauge.with.dots.needle.33percent",
                            description: Text(store.transport.status.isConnected
                                ? "宿主机未能返回账号配额信息，请确认桌面端 Antigravity 或 agy CLI 已登录。"
                                : "连接至 Mac 宿主机后即可实时查看周额度与 5 小时滚动额度。")
                        )
                        .padding(.top, 36)
                    }
                }
                .padding(16)
            }
            .background(AgyTheme.canvas)
            .navigationTitle("账号配额")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Task { await store.refreshAccountQuota(force: true) }
                        AgyHaptics.lightTap()
                    } label: {
                        if store.isLoadingQuota {
                            ProgressView()
                                .scaleEffect(0.8)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(store.isLoadingQuota || !store.transport.status.isConnected)
                    .accessibilityLabel("刷新配额")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
    }

    private func accountHeader(_ quota: AccountQuotaSummary) -> some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(AgyTheme.accent.opacity(0.14))
                    .frame(width: 40, height: 40)
                Image(systemName: "person.crop.circle.badge.checkmark")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(AgyTheme.accent)
            }

            VStack(alignment: .leading, spacing: 2.5) {
                HStack(spacing: 6) {
                    Text(quota.accountName ?? "当前账号")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if let plan = quota.planName, !plan.isEmpty {
                        Text(plan)
                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                            .foregroundStyle(AgyTheme.accent)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(AgyTheme.accent.opacity(0.12), in: Capsule())
                    }
                }
                HStack(spacing: 6) {
                    if let masked = quota.maskedEmail, !masked.isEmpty {
                        Text(masked)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(AgyTheme.subtleText)
                            .lineLimit(1)
                    }
                    Text("· \(quota.sourceBadgeTitle)\(quota.stale ? "（缓存）" : "")")
                        .font(.system(size: 11.5))
                        .foregroundStyle(quota.stale ? AgyTheme.warning : AgyTheme.subtleText)
                }
            }
            Spacer(minLength: 4)
        }
        .padding(14)
        .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(AgyTheme.hairline, lineWidth: 0.8)
        )
    }

    private func groupCard(_ group: QuotaGroupItem) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 7) {
                    Circle()
                        .fill(QuotaVisualStyle.groupAccent(for: group))
                        .frame(width: 7, height: 7)
                    Text(group.name)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(.primary)
                    Spacer()
                }
                if let desc = group.cleanDescription, !desc.isEmpty {
                    Text(desc)
                        .font(.system(size: 11.5))
                        .foregroundStyle(AgyTheme.subtleText)
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            HStack(spacing: 14) {
                if let fiveHour = group.fiveHourBucket {
                    detailBucketColumn(title: "5 小时额度", bucket: fiveHour)
                }
                if group.fiveHourBucket != nil && group.weeklyBucket != nil {
                    Rectangle()
                        .fill(AgyTheme.hairline)
                        .frame(width: 0.8, height: 96)
                }
                if let weekly = group.weeklyBucket {
                    detailBucketColumn(title: "周额度", bucket: weekly)
                }
            }
            .frame(maxWidth: .infinity)
        }
        .padding(16)
        .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(AgyTheme.hairline, lineWidth: 0.8)
        )
    }

    private func detailBucketColumn(title: String, bucket: QuotaBucketItem) -> some View {
        let tint = QuotaVisualStyle.ringColor(for: bucket.clampedFraction)
        return VStack(spacing: 8) {
            QuotaRingGauge(
                fraction: bucket.clampedFraction,
                size: 74,
                lineWidth: 5.5,
                showsPercentSign: true
            )

            VStack(spacing: 2) {
                Text(title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(.primary)
                Text(bucket.compactResetLabel())
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(tint)
                if let ts = bucket.localizedResetTimestamp() {
                    Text("\(ts) 重置")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(AgyTheme.subtleText)
                } else {
                    Text(bucket.remainingPercent >= 100 ? "当前未消耗" : "按窗口滚动")
                        .font(.system(size: 10))
                        .foregroundStyle(AgyTheme.subtleText)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue("剩余 \(bucket.remainingPercent)%，\(bucket.compactResetLabel())")
    }
}
