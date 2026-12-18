import SwiftUI
import UIKit
import CoreImage

public enum VariableBlurDirection: Sendable {
    /// Sharp (0pt blur) at top, progressively diffusing into deep optical Gaussian blur toward the bottom edge.
    case blurredBottomClearTop
    /// Deep optical Gaussian blur at top, progressively clearing to sharp (0pt blur) toward the bottom edge.
    case blurredTopClearBottom
}

/// Native hardware-accelerated Progressive / Variable Gaussian Blur backed by CoreAnimation's
/// `CABackdropLayer` + `variableBlur` `CAFilter` (identical optical diffusion used in Apple Maps / Photos).
///
/// Unlike masking a `.regularMaterial` with a gradient (which merely alpha-blends a translucent gray fog),
/// this changes the per-pixel Gaussian blur radius continuously from `0pt` to `maxBlurRadius` with zero opaque haze.
public struct VariableBlurView: UIViewRepresentable {
    public var maxBlurRadius: CGFloat
    public var direction: VariableBlurDirection
    /// Normalized location (0...1) where blur starts ramping up from 0pt.
    public var startOffset: CGFloat

    public init(
        maxBlurRadius: CGFloat = 22,
        direction: VariableBlurDirection = .blurredBottomClearTop,
        startOffset: CGFloat = 0.0
    ) {
        self.maxBlurRadius = maxBlurRadius
        self.direction = direction
        self.startOffset = startOffset
    }

    public func makeUIView(context: Context) -> VariableBlurUIView {
        VariableBlurUIView(
            maxBlurRadius: maxBlurRadius,
            direction: direction,
            startOffset: startOffset
        )
    }

    public func updateUIView(_ uiView: VariableBlurUIView, context: Context) {
        uiView.configure(
            maxBlurRadius: maxBlurRadius,
            direction: direction,
            startOffset: startOffset
        )
    }
}

public final class VariableBlurUIView: UIVisualEffectView {
    private var currentRadius: CGFloat = -1
    private var currentDirection: VariableBlurDirection = .blurredBottomClearTop
    private var currentStartOffset: CGFloat = -1
    public private(set) var isUsingNativeVariableBlur: Bool = false

    public init(
        maxBlurRadius: CGFloat = 22,
        direction: VariableBlurDirection = .blurredBottomClearTop,
        startOffset: CGFloat = 0
    ) {
        super.init(effect: UIBlurEffect(style: .regular))
        isUserInteractionEnabled = false
        backgroundColor = .clear
        configure(maxBlurRadius: maxBlurRadius, direction: direction, startOffset: startOffset)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    public override func didMoveToWindow() {
        super.didMoveToWindow()
        guard let window else { return }
        if let backdropLayer = subviews.first?.layer {
            backdropLayer.setValue(window.screen.scale, forKey: "scale")
        }
        stripTintOverlaySubviews()
    }

    public override func layoutSubviews() {
        super.layoutSubviews()
        stripTintOverlaySubviews()
    }

    public func configure(
        maxBlurRadius: CGFloat,
        direction: VariableBlurDirection,
        startOffset: CGFloat
    ) {
        guard currentRadius != maxBlurRadius
            || currentDirection != direction
            || currentStartOffset != startOffset else {
            return
        }
        currentRadius = maxBlurRadius
        currentDirection = direction
        currentStartOffset = startOffset

        stripTintOverlaySubviews()

        guard let filter = Self.makeVariableBlurFilter(
            maxBlurRadius: maxBlurRadius,
            direction: direction,
            startOffset: startOffset
        ), let backdropLayer = subviews.first?.layer else {
            isUsingNativeVariableBlur = false
            return
        }

        backdropLayer.filters = [filter]
        backdropLayer.setValue(window?.screen.scale ?? 3.0, forKey: "scale")
        isUsingNativeVariableBlur = true
    }

    /// Removes UIVisualEffectView's built-in translucent tint subviews so only pure optical Gaussian
    /// backdrop diffusion remains (zero milky/dark opaque sheet).
    private func stripTintOverlaySubviews() {
        for subview in subviews.dropFirst() {
            subview.alpha = 0
            subview.isHidden = true
        }
        if let backdropView = subviews.first {
            backdropView.backgroundColor = .clear
        }
    }

    public static func makeVariableBlurFilter(
        maxBlurRadius: CGFloat,
        direction: VariableBlurDirection,
        startOffset: CGFloat
    ) -> NSObject? {
        // Dynamically instantiate CoreAnimation's CAFilter("variableBlur") safely without private linking
        guard let filterClass = NSClassFromString("CAFilter") as? NSObject.Type else {
            return nil
        }
        let selector = NSSelectorFromString("filterWithType:")
        guard filterClass.responds(to: selector),
              let filter = filterClass.perform(selector, with: "variableBlur")?.takeUnretainedValue() as? NSObject else {
            return nil
        }

        guard let maskImage = makeGradientMaskImage(direction: direction, startOffset: startOffset) else {
            return nil
        }

        filter.setValue(maskImage, forKey: "inputMaskImage")
        filter.setValue(maxBlurRadius, forKey: "inputRadius")
        filter.setValue(true, forKey: "inputNormalizeEdges")
        return filter
    }

    /// Builds a high-precision 1×256 alpha ramp CGImage with an optical smoothstep diffusion curve.
    /// Alpha 0.0 = 0pt blur (crystal clear), Alpha 1.0 = maxBlurRadius (full creamy Gaussian diffusion).
    private static func makeGradientMaskImage(
        direction: VariableBlurDirection,
        startOffset: CGFloat
    ) -> CGImage? {
        let width = 1
        let height = 256
        let bytesPerRow = width * 4
        var pixels = [UInt8](repeating: 0, count: height * bytesPerRow)

        let clampedStart = min(max(startOffset, 0.0), 0.85)
        let span = max(0.001, 1.0 - clampedStart)

        for y in 0..<height {
            // CoreGraphics buffer row 0 is the TOP of the image
            let normalizedY = CGFloat(y) / CGFloat(height - 1)
            let progress: CGFloat
            switch direction {
            case .blurredBottomClearTop:
                progress = normalizedY
            case .blurredTopClearBottom:
                progress = 1.0 - normalizedY
            }

            let t = min(max((progress - clampedStart) / span, 0.0), 1.0)
            // Responsive optical diffusion curve: zero-radius crisp edge at t=0, immediately perceptible
            // feathering within the first ~8-10pt (half a line height), deepening smoothly to maxBlurRadius.
            let opticalCurve = pow(t, 1.08)
            let alphaByte = UInt8(min(max(Int(round(opticalCurve * 255.0)), 0), 255))

            let offset = y * bytesPerRow
            pixels[offset + 0] = 0
            pixels[offset + 1] = 0
            pixels[offset + 2] = 0
            pixels[offset + 3] = alphaByte
        }

        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue)
        guard let provider = CGDataProvider(data: Data(pixels) as CFData) else { return nil }
        return CGImage(
            width: width,
            height: height,
            bitsPerComponent: 8,
            bitsPerPixel: 32,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo,
            provider: provider,
            decode: nil,
            shouldInterpolate: true,
            intent: .defaultIntent
        )
    }
}
