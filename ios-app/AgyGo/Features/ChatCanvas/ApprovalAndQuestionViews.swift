import SwiftUI

public struct StickyApprovalCard: View {
    public let approval: ApprovalRequestItem
    public let onDecision: (ApprovalDecision, String) -> Void
    @State private var isSubmitting = false

    private var accentColor: Color {
        switch approval.riskLevel {
        case .high: return AgyTheme.danger
        case .medium: return AgyTheme.warning
        case .low: return AgyTheme.accent
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 8) {
                Image(systemName: approval.requireBiometric ? "faceid" : "shield.lefthalf.filled")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(accentColor)

                Text(approval.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                Spacer()

                Text(approval.riskLevel.label)
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .foregroundStyle(accentColor)
                    .background(accentColor.opacity(0.14), in: Capsule())
            }

            Text(approval.commandOrTarget)
                .font(AgyTheme.monoFont)
                .lineSpacing(3)
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 11)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AgyTheme.codeBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(accentColor.opacity(0.32), lineWidth: 1)
                )

            if !approval.rationale.isEmpty {
                Text(approval.rationale)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 8) {
                Button {
                    isSubmitting = true
                    onDecision(.deny, "Rejected on iOS")
                } label: {
                    Text("拒绝")
                        .font(.subheadline.weight(.medium))
                        .frame(maxWidth: .infinity, minHeight: 40)
                        .foregroundStyle(AgyTheme.danger)
                        .background(AgyTheme.danger.opacity(0.12), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(isSubmitting)

                if !approval.requireBiometric {
                    Button {
                        isSubmitting = true
                        onDecision(.approveAlways, "")
                    } label: {
                        Text("始终允许")
                            .font(.subheadline.weight(.medium))
                            .frame(maxWidth: .infinity, minHeight: 40)
                            .foregroundStyle(.primary)
                            .background(AgyTheme.elevatedSurface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(isSubmitting)
                }

                Button {
                    isSubmitting = true
                    onDecision(.approveOnce, "")
                } label: {
                    HStack(spacing: 5) {
                        if approval.requireBiometric {
                            Image(systemName: "faceid")
                        }
                        Text(approval.requireBiometric ? "面容确认批准" : "批准执行")
                    }
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, minHeight: 40)
                    .foregroundStyle(.white)
                    .background(approval.requireBiometric ? AgyTheme.danger : AgyTheme.accent, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(isSubmitting)
            }
        }
        .padding(14)
        .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(accentColor.opacity(0.45), lineWidth: 1.2)
        )
        .shadow(color: .black.opacity(0.18), radius: 14, y: 6)
    }
}

public struct QuestionPromptCard: View {
    public let question: QuestionPromptItem
    public let onSubmit: ([String], String) -> Void
    @State private var selectedIds: Set<String> = []
    @State private var customAnswer: String = ""

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(question.prompt, systemImage: "questionmark.circle.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)

            VStack(spacing: 6) {
                ForEach(question.options) { opt in
                    let isSelected = selectedIds.contains(opt.id)
                    Button {
                        if question.multiSelect {
                            if isSelected { selectedIds.remove(opt.id) }
                            else { selectedIds.insert(opt.id) }
                        } else {
                            selectedIds = [opt.id]
                        }
                        AgyHaptics.lightTap()
                    } label: {
                        HStack {
                            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(isSelected ? AgyTheme.accent : .secondary)
                            Text(opt.label)
                                .font(.subheadline)
                                .foregroundStyle(.primary)
                            Spacer()
                            if opt.recommended {
                                Text("推荐")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(AgyTheme.accent)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(AgyTheme.accent.opacity(0.12), in: Capsule())
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(
                            isSelected ? AgyTheme.accent.opacity(0.12) : AgyTheme.elevatedSurface,
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }

            HStack(spacing: 8) {
                TextField("或输入自定义回复...", text: $customAnswer)
                    .textFieldStyle(.plain)
                    .font(.subheadline)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(AgyTheme.codeBackground, in: RoundedRectangle(cornerRadius: 9, style: .continuous))

                Button("提交") {
                    onSubmit(Array(selectedIds), customAnswer)
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 16)
                .padding(.vertical, 9)
                .background(AgyTheme.accent, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .disabled(selectedIds.isEmpty && customAnswer.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(14)
        .background(AgyTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(AgyTheme.accent.opacity(0.35), lineWidth: 1)
        )
    }
}
