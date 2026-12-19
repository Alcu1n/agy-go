import SwiftUI
import UIKit
import CoreImage

public enum VariableBlurDirection: Hashable, Sendable {
    /// Sharp (0pt blur) at top, progressively diffusing into deep optical Gaussian blur toward the bottom edge.
    case blurredBottomClearTop
    /// Deep optical Gaussian blur at top, progressively clearing to sharp (0pt blur) toward the bottom edge.
    case blurredTopClearBottom
}

/// Native hardware-accelerated Progressive / Variable Gaussian Blur backed by CoreAnimation's
/// `CABackdropLayer` + `variableBlur` `CAFilter` (identical optical diffusion used in Apple Maps / Photos).
///
/// Key engineering guarantees:
/// 1. Static mask image cache (zero repeated CGImage allocations across view recreations).
/// 2. Active KVO + lifecycle guard on `_UIVisualEffectBackdropView.layer.filters`:
///    UIKit routinely resets `UIVisualEffectView`'s internal backdrop filters back to a uniform
///    `gaussianBlur` after scene reactivation, sheet/drawer transitions, or trait updates — which
///    causes an abrupt hard blur seam. Our guard detects and restores the `variableBlur` filter
///    synchronously inside the same CoreAnimation transaction so a hard seam can never render.
public struct VariableBlurView: UIViewRepresentable, Equatable {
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

    nonisolated public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.maxBlurRadius == rhs.maxBlurRadius
            && lhs.direction == rhs.direction
            && lhs.startOffset == rhs.startOffset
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
        uiView.enforceVariableBlur()
    }
}

public final class VariableBlurUIView: UIVisualEffectView {
    private struct MaskKey: Hashable {
        let direction: VariableBlurDirection
        let startBucket: Int
    }

    @MainActor
    private static var maskImageCache: [MaskKey: CGImage] = [:]

    private var currentRadius: CGFloat = -1
    private var currentDirection: VariableBlurDirection = .blurredBottomClearTop
    private var currentStartOffset: CGFloat = -1
    private var cachedFilter: NSObject?
    private weak var observedBackdropLayer: CALayer?
    nonisolated(unsafe) private var filtersObservation: NSKeyValueObservation?
    nonisolated(unsafe) private var foregroundObservers: [NSObjectProtocol] = []
    private var isEnforcingFilter = false

    public private(set) var isUsingNativeVariableBlur: Bool = false

    public init(
        maxBlurRadius: CGFloat = 22,
        direction: VariableBlurDirection = .blurredBottomClearTop,
        startOffset: CGFloat = 0
    ) {
        super.init(effect: UIBlurEffect(style: .regular))
        isUserInteractionEnabled = false
        backgroundColor = .clear
        installLifecycleGuards()
        configure(maxBlurRadius: maxBlurRadius, direction: direction, startOffset: startOffset)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        filtersObservation?.invalidate()
        for token in foregroundObservers {
            NotificationCenter.default.removeObserver(token)
        }
    }

    private func installLifecycleGuards() {
        registerForTraitChanges([
            UITraitUserInterfaceStyle.self,
            UITraitDisplayScale.self,
            UITraitAccessibilityContrast.self,
            UITraitUserInterfaceLevel.self
        ]) { (self: VariableBlurUIView, _) in
            self.enforceVariableBlur()
        }

        let nc = NotificationCenter.default
        let activeToken = nc.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.enforceVariableBlur()
            }
        }
        let fgToken = nc.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.enforceVariableBlur()
            }
        }
        foregroundObservers = [activeToken, fgToken]
    }

    public override func didMoveToSuperview() {
        super.didMoveToSuperview()
        enforceVariableBlur()
    }

    public override func didMoveToWindow() {
        super.didMoveToWindow()
        enforceVariableBlur()
    }

    public override func layoutSubviews() {
        super.layoutSubviews()
        enforceVariableBlur()
    }

    public func configure(
        maxBlurRadius: CGFloat,
        direction: VariableBlurDirection,
        startOffset: CGFloat
    ) {
        let paramsChanged = currentRadius != maxBlurRadius
            || currentDirection != direction
            || currentStartOffset != startOffset

        if paramsChanged || cachedFilter == nil {
            currentRadius = maxBlurRadius
            currentDirection = direction
            currentStartOffset = startOffset
            cachedFilter = Self.makeVariableBlurFilter(
                maxBlurRadius: maxBlurRadius,
                direction: direction,
                startOffset: startOffset
            )
        }

        enforceVariableBlur()
    }

    /// Verifies that the internal `_UIVisualEffectBackdropView` still uses our `variableBlur` filter
    /// and that no opaque tint subview has been re-enabled by UIKit.
    public func enforceVariableBlur() {
        guard !isEnforcingFilter else { return }
        isEnforcingFilter = true
        defer { isEnforcingFilter = false }

        stripTintOverlaySubviews()

        guard let filter = cachedFilter,
              let backdropView = findBackdropView() else {
            isUsingNativeVariableBlur = false
            return
        }

        let backdropLayer = backdropView.layer
        attachFilterObserverIfNeeded(to: backdropLayer)

        let existing = backdropLayer.filters as? [NSObject]
        let alreadyApplied = existing?.count == 1 && existing?.first === filter
        if !alreadyApplied {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            backdropLayer.filters = [filter]
            backdropLayer.setValue(window?.screen.scale ?? traitCollection.displayScale.clampedScale, forKey: "scale")
            CATransaction.commit()
        } else {
            let targetScale = window?.screen.scale ?? traitCollection.displayScale.clampedScale
            if (backdropLayer.value(forKey: "scale") as? CGFloat) != targetScale {
                backdropLayer.setValue(targetScale, forKey: "scale")
            }
        }

        isUsingNativeVariableBlur = true
    }

    private func findBackdropView() -> UIView? {
        for subview in subviews {
            let clsName = String(describing: type(of: subview))
            if clsName.contains("Backdrop") {
                return subview
            }
        }
        return subviews.first
    }

    private func attachFilterObserverIfNeeded(to backdropLayer: CALayer) {
        if observedBackdropLayer === backdropLayer, filtersObservation != nil {
            return
        }
        filtersObservation?.invalidate()
        observedBackdropLayer = backdropLayer
        // Intercept UIKit resetting `backdropLayer.filters` back to uniform `gaussianBlur` in real time
        filtersObservation = backdropLayer.observe(\.filters, options: [.new]) { [weak self] _, _ in
            guard let self else { return }
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    self.enforceVariableBlur()
                }
            } else {
                Task { @MainActor [weak self] in
                    self?.enforceVariableBlur()
                }
            }
        }
    }

    /// Removes UIVisualEffectView's built-in translucent tint subviews so only pure optical Gaussian
    /// backdrop diffusion remains (zero milky/dark opaque sheet).
    private func stripTintOverlaySubviews() {
        let backdrop = findBackdropView()
        for subview in subviews {
            if subview === backdrop {
                subview.backgroundColor = .clear
                subview.isHidden = false
                subview.alpha = 1
            } else {
                if !subview.isHidden { subview.isHidden = true }
                if subview.alpha != 0 { subview.alpha = 0 }
            }
        }
    }

    public static func makeVariableBlurFilter(
        maxBlurRadius: CGFloat,
        direction: VariableBlurDirection,
        startOffset: CGFloat
    ) -> NSObject? {
        guard let filterClass = NSClassFromString("CAFilter") as? NSObject.Type else {
            return nil
        }
        let selector = NSSelectorFromString("filterWithType:")
        guard filterClass.responds(to: selector),
              let filter = filterClass.perform(selector, with: "variableBlur")?.takeUnretainedValue() as? NSObject else {
            return nil
        }

        guard let maskImage = cachedGradientMaskImage(direction: direction, startOffset: startOffset) else {
            return nil
        }

        filter.setValue(maskImage, forKey: "inputMaskImage")
        filter.setValue(maxBlurRadius, forKey: "inputRadius")
        filter.setValue(true, forKey: "inputNormalizeEdges")
        return filter
    }

    private static func cachedGradientMaskImage(
        direction: VariableBlurDirection,
        startOffset: CGFloat
    ) -> CGImage? {
        let key = MaskKey(direction: direction, startBucket: Int((startOffset * 1000).rounded()))
        if let hit = maskImageCache[key] {
            return hit
        }
        guard let built = makeGradientMaskImage(direction: direction, startOffset: startOffset) else {
            return nil
        }
        maskImageCache[key] = built
        return built
    }

    /// Builds a high-precision 1×256 alpha ramp CGImage with a responsive optical diffusion curve.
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
            let normalizedY = CGFloat(y) / CGFloat(height - 1)
            let progress: CGFloat
            switch direction {
            case .blurredBottomClearTop:
                progress = normalizedY
            case .blurredTopClearBottom:
                progress = 1.0 - normalizedY
            }

            let t = min(max((progress - clampedStart) / span, 0.0), 1.0)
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

private extension CGFloat {
    var clampedScale: CGFloat {
        self > 0 ? self : 3.0
    }
}
