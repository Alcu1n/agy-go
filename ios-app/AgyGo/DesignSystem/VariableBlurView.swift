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
    /// Power exponent controlling how gradually blur feathers in from 0pt (higher = softer, slower onset).
    public var curveExponent: CGFloat

    public init(
        maxBlurRadius: CGFloat = 22,
        direction: VariableBlurDirection = .blurredBottomClearTop,
        startOffset: CGFloat = 0.0,
        curveExponent: CGFloat = 2.6
    ) {
        self.maxBlurRadius = maxBlurRadius
        self.direction = direction
        self.startOffset = startOffset
        self.curveExponent = curveExponent
    }

    nonisolated public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.maxBlurRadius == rhs.maxBlurRadius
            && lhs.direction == rhs.direction
            && lhs.startOffset == rhs.startOffset
            && lhs.curveExponent == rhs.curveExponent
    }

    public func makeUIView(context: Context) -> VariableBlurUIView {
        VariableBlurUIView(
            maxBlurRadius: maxBlurRadius,
            direction: direction,
            startOffset: startOffset,
            curveExponent: curveExponent
        )
    }

    public func updateUIView(_ uiView: VariableBlurUIView, context: Context) {
        uiView.configure(
            maxBlurRadius: maxBlurRadius,
            direction: direction,
            startOffset: startOffset,
            curveExponent: curveExponent
        )
        uiView.enforceVariableBlur()
    }
}

public final class VariableBlurUIView: UIVisualEffectView {
    private struct MaskKey: Hashable {
        let direction: VariableBlurDirection
        let startBucket: Int
        let expBucket: Int
    }

    @MainActor
    private static var maskImageCache: [MaskKey: CGImage] = [:]

    private var currentRadius: CGFloat = -1
    private var currentDirection: VariableBlurDirection = .blurredBottomClearTop
    private var currentStartOffset: CGFloat = -1
    private var currentCurveExponent: CGFloat = -1
    private var cachedFilter: NSObject?
    private weak var observedBackdropLayer: CALayer?
    nonisolated(unsafe) private var filtersObservation: NSKeyValueObservation?
    nonisolated(unsafe) private var foregroundObservers: [NSObjectProtocol] = []
    private var isEnforcingFilter = false

    public private(set) var isUsingNativeVariableBlur: Bool = false

    public init(
        maxBlurRadius: CGFloat = 22,
        direction: VariableBlurDirection = .blurredBottomClearTop,
        startOffset: CGFloat = 0,
        curveExponent: CGFloat = 2.6
    ) {
        super.init(effect: UIBlurEffect(style: .regular))
        isUserInteractionEnabled = false
        backgroundColor = .clear
        installLifecycleGuards()
        configure(
            maxBlurRadius: maxBlurRadius,
            direction: direction,
            startOffset: startOffset,
            curveExponent: curveExponent
        )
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
        startOffset: CGFloat,
        curveExponent: CGFloat = 2.6
    ) {
        let paramsChanged = currentRadius != maxBlurRadius
            || currentDirection != direction
            || currentStartOffset != startOffset
            || currentCurveExponent != curveExponent

        if paramsChanged || cachedFilter == nil {
            currentRadius = maxBlurRadius
            currentDirection = direction
            currentStartOffset = startOffset
            currentCurveExponent = curveExponent
            cachedFilter = Self.makeVariableBlurFilter(
                maxBlurRadius: maxBlurRadius,
                direction: direction,
                startOffset: startOffset,
                curveExponent: curveExponent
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
        startOffset: CGFloat,
        curveExponent: CGFloat = 2.6
    ) -> NSObject? {
        guard let filterClass = NSClassFromString("CAFilter") as? NSObject.Type else {
            return nil
        }
        let selector = NSSelectorFromString("filterWithType:")
        guard filterClass.responds(to: selector),
              let filter = filterClass.perform(selector, with: "variableBlur")?.takeUnretainedValue() as? NSObject else {
            return nil
        }

        guard let maskImage = cachedGradientMaskImage(
            direction: direction,
            startOffset: startOffset,
            curveExponent: curveExponent
        ) else {
            return nil
        }

        filter.setValue(maskImage, forKey: "inputMaskImage")
        filter.setValue(maxBlurRadius, forKey: "inputRadius")
        filter.setValue(true, forKey: "inputNormalizeEdges")
        return filter
    }

    private static func cachedGradientMaskImage(
        direction: VariableBlurDirection,
        startOffset: CGFloat,
        curveExponent: CGFloat
    ) -> CGImage? {
        let key = MaskKey(
            direction: direction,
            startBucket: Int((startOffset * 1000).rounded()),
            expBucket: Int((curveExponent * 100).rounded())
        )
        if let hit = maskImageCache[key] {
            return hit
        }
        guard let built = makeGradientMaskImage(
            direction: direction,
            startOffset: startOffset,
            curveExponent: curveExponent
        ) else {
            return nil
        }
        maskImageCache[key] = built
        return built
    }

    /// Builds a high-precision 1×512 alpha ramp CGImage calibrated to counteract `CAFilter("variableBlur")`'s
    /// internal mipmap LOD jump at low alpha values. Using a high-order ease-in (`pow(u, curveExponent)`)
    /// with zero 1st & 2nd derivatives at `startOffset` eliminates any visible onset line.
    private static func makeGradientMaskImage(
        direction: VariableBlurDirection,
        startOffset: CGFloat,
        curveExponent: CGFloat
    ) -> CGImage? {
        let width = 1
        let height = 512
        let bytesPerRow = width * 4
        var pixels = [UInt8](repeating: 0, count: height * bytesPerRow)

        let clampedStart = min(max(startOffset, 0.0), 0.70)
        let span = max(0.001, 1.0 - clampedStart)
        let exp = max(1.0, curveExponent)

        for y in 0..<height {
            let normalizedY = CGFloat(y) / CGFloat(height - 1)
            let progress: CGFloat
            switch direction {
            case .blurredBottomClearTop:
                progress = normalizedY
            case .blurredTopClearBottom:
                progress = 1.0 - normalizedY
            }

            let u = min(max((progress - clampedStart) / span, 0.0), 1.0)
            // High-order smooth power ramp: f(0)=0, f'(0)=0, f''(0)=0
            // Releases alpha byte smoothly (0 -> 1 -> 2 -> 5 -> 12 -> 28 -> 64 -> 140 -> 255)
            // so Retina text feathers seamlessly with zero perceptible "blur start line".
            let perceptualCurve = pow(u, exp)
            let alphaByte = UInt8(min(max(Int(round(perceptualCurve * 255.0)), 0), 255))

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

// MARK: - Real-Time Hardware Linear Gaussian Blur Backdrop (for Sidebar Drawer & Modal Depth)

/// Animatable SwiftUI wrapper that drives CoreAnimation's native `CAFilter("gaussianBlur")`
/// `inputRadius` linearly frame-by-frame at 120Hz ProMotion with lush full-kernel optical
/// diffusion (`scale = 1.0`, `inputNormalizeEdges = true`) and subtle saturation boost so
/// large blur radii stay vibrant and atmospheric rather than muddy.
public struct LinearGaussianBackdropView: View, Animatable {
    public var blurRadius: CGFloat
    public var tintColor: Color
    public var tintOpacity: Double
    public var saturation: CGFloat

    nonisolated public var animatableData: AnimatablePair<CGFloat, Double> {
        get { AnimatablePair(blurRadius, tintOpacity) }
        set {
            blurRadius = newValue.first
            tintOpacity = newValue.second
        }
    }

    public init(
        blurRadius: CGFloat,
        tintColor: Color = .black,
        tintOpacity: Double = 0.0,
        saturation: CGFloat = 1.14
    ) {
        self.blurRadius = blurRadius
        self.tintColor = tintColor
        self.tintOpacity = tintOpacity
        self.saturation = saturation
    }

    public var body: some View {
        ZStack {
            if blurRadius > 0.05 {
                GaussianBackdropRepresentable(blurRadius: blurRadius, saturation: saturation)
                    .allowsHitTesting(false)
            }
            if tintOpacity > 0.002 {
                tintColor
                    .opacity(tintOpacity)
                    .allowsHitTesting(false)
            }
        }
        .ignoresSafeArea()
    }
}

private struct GaussianBackdropRepresentable: UIViewRepresentable {
    var blurRadius: CGFloat
    var saturation: CGFloat

    func makeUIView(context: Context) -> GaussianBackdropUIView {
        GaussianBackdropUIView(blurRadius: blurRadius, saturation: saturation)
    }

    func updateUIView(_ uiView: GaussianBackdropUIView, context: Context) {
        uiView.setBlurRadius(blurRadius, saturation: saturation)
    }
}

/// Hardware-backed uniform Gaussian blur layer on `_UIVisualEffectBackdropView` whose `inputRadius`
/// can be driven linearly from `0pt` to large diffused radii (`36pt+`) without milky
/// UIVisualEffectView tint sheets or UIKit filter resets.
public final class GaussianBackdropUIView: UIVisualEffectView {
    private var currentRadius: CGFloat = -1
    private var currentSaturation: CGFloat = 1.14
    private var gaussianFilter: NSObject?
    private var saturateFilter: NSObject?
    private weak var observedBackdropLayer: CALayer?
    nonisolated(unsafe) private var filtersObservation: NSKeyValueObservation?
    private var isEnforcing = false

    public private(set) var isUsingNativeGaussianBlur: Bool = false

    public init(blurRadius: CGFloat = 0, saturation: CGFloat = 1.14) {
        super.init(effect: UIBlurEffect(style: .regular))
        isUserInteractionEnabled = false
        backgroundColor = .clear
        currentSaturation = saturation
        gaussianFilter = Self.makeGaussianBlurFilter(radius: max(0, blurRadius))
        saturateFilter = Self.makeColorSaturateFilter(amount: Self.effectiveSaturation(for: max(0, blurRadius), target: saturation))
        setBlurRadius(blurRadius, saturation: saturation)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        filtersObservation?.invalidate()
    }

    public override func didMoveToSuperview() {
        super.didMoveToSuperview()
        enforceGaussianBlur()
    }

    public override func didMoveToWindow() {
        super.didMoveToWindow()
        enforceGaussianBlur()
    }

    public override func layoutSubviews() {
        super.layoutSubviews()
        enforceGaussianBlur()
    }

    public func setBlurRadius(_ radius: CGFloat, saturation: CGFloat = 1.14) {
        let clamped = max(0, radius)
        let satChanged = abs(saturation - currentSaturation) > 0.005
        guard abs(clamped - currentRadius) > 0.02 || satChanged || gaussianFilter == nil else {
            enforceGaussianBlur()
            return
        }
        currentRadius = clamped
        currentSaturation = saturation
        let effSat = Self.effectiveSaturation(for: clamped, target: saturation)

        if gaussianFilter == nil {
            gaussianFilter = Self.makeGaussianBlurFilter(radius: clamped)
        } else {
            gaussianFilter?.setValue(clamped, forKey: "inputRadius")
        }
        if saturateFilter == nil {
            saturateFilter = Self.makeColorSaturateFilter(amount: effSat)
        } else {
            saturateFilter?.setValue(effSat, forKey: "inputAmount")
        }
        enforceGaussianBlur(forceRadiusUpdate: true)
    }

    public func enforceGaussianBlur(forceRadiusUpdate: Bool = false) {
        guard !isEnforcing else { return }
        isEnforcing = true
        defer { isEnforcing = false }

        stripTintSubviews()

        guard let filter = gaussianFilter,
              let backdropView = findBackdropView() else {
            isUsingNativeGaussianBlur = false
            return
        }

        let backdropLayer = backdropView.layer
        attachObserverIfNeeded(to: backdropLayer)

        let desiredFilters: [NSObject] = saturateFilter.map { [filter, $0] } ?? [filter]
        let effSat = Self.effectiveSaturation(for: max(0, currentRadius), target: currentSaturation)

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let existing = backdropLayer.filters as? [NSObject]
        let alreadyAttached = existing?.count == desiredFilters.count
            && zip(existing ?? [], desiredFilters).allSatisfy { $0 === $1 }
        if !alreadyAttached {
            backdropLayer.filters = desiredFilters
        } else if forceRadiusUpdate {
            // Re-assign filter keyPaths directly on the layer so WindowServer updates every frame linearly
            backdropLayer.setValue(currentRadius, forKeyPath: "filters.gaussianBlur.inputRadius")
            if saturateFilter != nil {
                backdropLayer.setValue(effSat, forKeyPath: "filters.colorSaturate.inputAmount")
            }
        }
        // Use 1.0 logical-pixel backdrop scale so large diffusion radii (32-44pt) sample the full
        // Gaussian kernel smoothly without hitting 3x kernel caps or introducing frame drops.
        let targetScale: CGFloat = 1.0
        if (backdropLayer.value(forKey: "scale") as? CGFloat) != targetScale {
            backdropLayer.setValue(targetScale, forKey: "scale")
        }
        CATransaction.commit()

        isUsingNativeGaussianBlur = true
    }

    private static func effectiveSaturation(for radius: CGFloat, target: CGFloat) -> CGFloat {
        let ramp = min(1.0, max(0.0, radius / 20.0))
        return 1.0 + (target - 1.0) * ramp
    }

    private func findBackdropView() -> UIView? {
        for subview in subviews {
            if String(describing: type(of: subview)).contains("Backdrop") {
                return subview
            }
        }
        return subviews.first
    }

    private func stripTintSubviews() {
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

    private func attachObserverIfNeeded(to backdropLayer: CALayer) {
        if observedBackdropLayer === backdropLayer, filtersObservation != nil { return }
        filtersObservation?.invalidate()
        observedBackdropLayer = backdropLayer
        filtersObservation = backdropLayer.observe(\.filters, options: [.new]) { [weak self] _, _ in
            guard let self else { return }
            if Thread.isMainThread {
                MainActor.assumeIsolated { self.enforceGaussianBlur() }
            } else {
                Task { @MainActor [weak self] in self?.enforceGaussianBlur() }
            }
        }
    }

    public static func makeGaussianBlurFilter(radius: CGFloat) -> NSObject? {
        guard let filterClass = NSClassFromString("CAFilter") as? NSObject.Type else { return nil }
        let selector = NSSelectorFromString("filterWithType:")
        guard filterClass.responds(to: selector),
              let filter = filterClass.perform(selector, with: "gaussianBlur")?.takeUnretainedValue() as? NSObject else {
            return nil
        }
        filter.setValue("gaussianBlur", forKey: "name")
        filter.setValue(radius, forKey: "inputRadius")
        filter.setValue(true, forKey: "inputNormalizeEdges")
        return filter
    }

    public static func makeColorSaturateFilter(amount: CGFloat) -> NSObject? {
        guard let filterClass = NSClassFromString("CAFilter") as? NSObject.Type else { return nil }
        let selector = NSSelectorFromString("filterWithType:")
        guard filterClass.responds(to: selector),
              let filter = filterClass.perform(selector, with: "colorSaturate")?.takeUnretainedValue() as? NSObject else {
            return nil
        }
        filter.setValue("colorSaturate", forKey: "name")
        filter.setValue(amount, forKey: "inputAmount")
        return filter
    }
}
