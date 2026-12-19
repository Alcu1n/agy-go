import SwiftUI
import UIKit

/// Monolith Craft Design System for Agy Go:
/// Aerospace minimalism meets Apple Pro Apps & iOS 26+ Liquid Glass.
public enum AgyTheme {
    // Primary Electric Indigo — reserved strictly for focal actions & live execution pulse
    public static let accent = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.44, green: 0.57, blue: 1.00, alpha: 1) // #7091FF
            : UIColor(red: 0.24, green: 0.37, blue: 0.92, alpha: 1) // #3D5EEB
    })

    // Deep Obsidian / Ceramic Frost layered surfaces
    public static let canvas = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.039, green: 0.047, blue: 0.063, alpha: 1) // #0A0C10
            : UIColor(red: 0.976, green: 0.980, blue: 0.988, alpha: 1) // #F9FAFC
    })

    public static let sidebarBackground = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.055, green: 0.067, blue: 0.090, alpha: 1) // #0E1117
            : UIColor(red: 0.953, green: 0.961, blue: 0.976, alpha: 1) // #F3F5F9
    })

    public static let surface = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.075, green: 0.090, blue: 0.122, alpha: 1) // #13171F
            : UIColor(red: 1.000, green: 1.000, blue: 1.000, alpha: 1) // #FFFFFF
    })

    public static let elevatedSurface = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.106, green: 0.129, blue: 0.173, alpha: 1) // #1B212C
            : UIColor(red: 0.933, green: 0.945, blue: 0.965, alpha: 1) // #EEF1F6
    })

    // Optical depth pair for superellipse segmented controls (thumb always rises above track)
    public static let segmentTrack = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.055, green: 0.067, blue: 0.092, alpha: 1) // #0E1117
            : UIColor(red: 0.933, green: 0.945, blue: 0.965, alpha: 1) // #EEF1F6
    })

    public static let segmentThumb = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.145, green: 0.176, blue: 0.235, alpha: 1) // #252D3C
            : UIColor(red: 1.000, green: 1.000, blue: 1.000, alpha: 1) // #FFFFFF
    })

    // Refined Satin Graphite User Message Bubble (eliminates garish bright-blue IM slabs)
    public static let userBubbleFill = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.114, green: 0.137, blue: 0.184, alpha: 1) // #1D232F
            : UIColor(red: 0.929, green: 0.941, blue: 0.965, alpha: 1) // #EDF0F6
    })

    public static let userBubbleStroke = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor.white.withAlphaComponent(0.11)
            : UIColor.black.withAlphaComponent(0.07)
    })

    public static let codeBackground = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.051, green: 0.063, blue: 0.086, alpha: 1) // #0D1016
            : UIColor(red: 0.949, green: 0.957, blue: 0.973, alpha: 1) // #F2F4F8
    })

    public static let hairline = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor.white.withAlphaComponent(0.085)
            : UIColor.black.withAlphaComponent(0.075)
    })

    public static let subtleText = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor.white.withAlphaComponent(0.56)
            : UIColor.black.withAlphaComponent(0.52)
    })

    // Semantic Status Colors
    public static let success = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.24, green: 0.85, blue: 0.56, alpha: 1)
            : UIColor(red: 0.07, green: 0.62, blue: 0.37, alpha: 1)
    })

    public static let warning = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.98, green: 0.75, blue: 0.26, alpha: 1)
            : UIColor(red: 0.80, green: 0.50, blue: 0.04, alpha: 1)
    })

    public static let danger = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.98, green: 0.42, blue: 0.44, alpha: 1)
            : UIColor(red: 0.84, green: 0.19, blue: 0.21, alpha: 1)
    })

    public static let diffAddedBg = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.12, green: 0.38, blue: 0.24, alpha: 0.32)
            : UIColor(red: 0.13, green: 0.68, blue: 0.36, alpha: 0.14)
    })

    public static let diffRemovedBg = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.55, green: 0.16, blue: 0.18, alpha: 0.34)
            : UIColor(red: 0.88, green: 0.22, blue: 0.24, alpha: 0.14)
    })

    // Typography
    public static let bodyFont = Font.system(size: 15.5, weight: .regular)
    public static let monoFont = Font.system(size: 13, weight: .regular, design: .monospaced)
    public static let monoSmall = Font.system(size: 11.5, weight: .medium, design: .monospaced)
}

/// Bespoke geometric brand emblem matching the Agy Go App Icon (levitating split chevron prism + horizon arc).
public struct AgyMarkGlyph: View {
    public var size: CGFloat = 18
    public var tint: Color = AgyTheme.accent

    public init(size: CGFloat = 18, tint: Color = AgyTheme.accent) {
        self.size = size
        self.tint = tint
    }

    public var body: some View {
        Canvas { ctx, canvasSize in
            let w = canvasSize.width
            let h = canvasSize.height
            let gap = w * 0.045

            // Left levitating prism wing
            var leftWing = Path()
            leftWing.move(to: CGPoint(x: w * 0.5 - gap, y: h * 0.08))
            leftWing.addLine(to: CGPoint(x: w * 0.12, y: h * 0.74))
            leftWing.addLine(to: CGPoint(x: w * 0.5 - gap, y: h * 0.58))
            leftWing.closeSubpath()
            ctx.fill(leftWing, with: .color(tint))

            // Right levitating prism wing (slightly translucent for faceted depth)
            var rightWing = Path()
            rightWing.move(to: CGPoint(x: w * 0.5 + gap, y: h * 0.08))
            rightWing.addLine(to: CGPoint(x: w * 0.88, y: h * 0.74))
            rightWing.addLine(to: CGPoint(x: w * 0.5 + gap, y: h * 0.58))
            rightWing.closeSubpath()
            ctx.fill(rightWing, with: .color(tint.opacity(0.62)))

            // Delicate antigravity horizon arc
            var arc = Path()
            arc.move(to: CGPoint(x: w * 0.22, y: h * 0.89))
            arc.addQuadCurve(
                to: CGPoint(x: w * 0.78, y: h * 0.89),
                control: CGPoint(x: w * 0.5, y: h * 0.78)
            )
            ctx.stroke(arc, with: .color(tint.opacity(0.75)), style: StrokeStyle(lineWidth: max(1.2, w * 0.065), lineCap: .round))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

public enum AgyHaptics {
    @MainActor public static func lightTap() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }
    @MainActor public static func mediumTap() {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    }
    @MainActor public static func selection() {
        UISelectionFeedbackGenerator().selectionChanged()
    }
    @MainActor public static func success() {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
    }
    @MainActor public static func warning() {
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
    }
    @MainActor public static func error() {
        UINotificationFeedbackGenerator().notificationOccurred(.error)
    }
}

public extension View {
    /// Floating Liquid Glass control capsule on iOS 26+, cleanly falling back to ultraThinMaterial on iOS 18–25.
    @ViewBuilder
    func agyFloatingGlass(interactive: Bool = false, tint: Color? = nil, cornerRadius: CGFloat = 24) -> some View {
        if #available(iOS 26.0, *) {
            let base: Glass = {
                var g = Glass.regular
                if let tint { g = g.tint(tint) }
                if interactive { g = g.interactive() }
                return g
            }()
            self.glassEffect(base, in: .rect(cornerRadius: cornerRadius))
        } else {
            self
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .strokeBorder(tint?.opacity(0.35) ?? AgyTheme.hairline, lineWidth: 1)
                )
        }
    }

    @ViewBuilder
    func agyFloatingCapsuleGlass(interactive: Bool = false, tint: Color? = nil) -> some View {
        if #available(iOS 26.0, *) {
            let base: Glass = {
                var g = Glass.regular
                if let tint { g = g.tint(tint) }
                if interactive { g = g.interactive() }
                return g
            }()
            self.glassEffect(base, in: .capsule)
        } else {
            self
                .background(.ultraThinMaterial, in: Capsule())
                .overlay(
                    Capsule()
                        .strokeBorder(tint?.opacity(0.35) ?? AgyTheme.hairline, lineWidth: 1)
                )
        }
    }

    /// Continuous superellipse (squircle) surface with optical 1px hairline stroke.
    func agySquircle(
        radius: CGFloat = 22,
        fill: Color = AgyTheme.surface,
        stroke: Color = AgyTheme.hairline,
        lineWidth: CGFloat = 1
    ) -> some View {
        self
            .background(fill, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .strokeBorder(stroke, lineWidth: lineWidth)
            )
    }
}

/// Custom continuous-superellipse segmented selector with concentric inner thumb.
public struct AgySquircleSegmentedControl<Option: Identifiable & Hashable>: View {
    public let options: [Option]
    @Binding public var selection: Option
    public let title: (Option) -> String
    @Namespace private var thumbNS

    public init(
        options: [Option],
        selection: Binding<Option>,
        title: @escaping (Option) -> String
    ) {
        self.options = options
        self._selection = selection
        self.title = title
    }

    public var body: some View {
        HStack(spacing: 3) {
            ForEach(options) { option in
                let isSelected = option == selection
                Button {
                    guard option != selection else { return }
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.84)) {
                        selection = option
                    }
                } label: {
                    Text(title(option))
                        .font(.system(size: 13.5, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(isSelected ? .primary : AgyTheme.subtleText)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .background {
                            if isSelected {
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .fill(AgyTheme.segmentThumb)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                                            .strokeBorder(AgyTheme.hairline, lineWidth: 0.8)
                                    )
                                    .shadow(color: .black.opacity(0.10), radius: 3, x: 0, y: 1)
                                    .matchedGeometryEffect(id: "agy_seg_thumb", in: thumbNS)
                            }
                        }
                        .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(3)
        .background(AgyTheme.segmentTrack, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(AgyTheme.hairline.opacity(0.75), lineWidth: 0.8)
        )
    }
}

public enum RelativeTimeFormatter {
    public static func compact(fromMs ms: Int64) -> String {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let diffSec = max(0, (nowMs - ms) / 1000)
        if diffSec < 60 { return "刚刚" }
        if diffSec < 3600 { return "\(diffSec / 60)m" }
        if diffSec < 86400 { return "\(diffSec / 3600)h" }
        let days = diffSec / 86400
        if days < 30 { return "\(days)d" }
        let date = Date(timeIntervalSince1970: Double(ms) / 1000.0)
        let fmt = DateFormatter()
        fmt.dateFormat = "MM/dd"
        return fmt.string(from: date)
    }
}
