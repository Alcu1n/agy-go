import SwiftUI
import UIKit

public struct RootNavigationView: View {
    @Bindable var store: AgyAppStore
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.colorScheme) private var colorScheme

    @State private var dragProgress: CGFloat? = nil

    private let drawerWidth: CGFloat = 312
    private let maxBackdropBlurRadius: CGFloat = 38.0

    private var physicalSafeAreaInsets: UIEdgeInsets {
        guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
              let window = scene.windows.first(where: \.isKeyWindow) ?? scene.windows.first else {
            return UIEdgeInsets(top: 54, left: 0, bottom: 34, right: 0)
        }
        return window.safeAreaInsets
    }

    public var body: some View {
        Group {
            if sizeClass == .regular {
                // iPadOS Three-column desktop-parity layout
                NavigationSplitView {
                    WorkspaceSidebarView(store: store)
                        .navigationSplitViewColumnWidth(min: 280, ideal: 310, max: 350)
                } detail: {
                    HStack(spacing: 0) {
                        ChatCanvasView(store: store, showDrawerButton: false)
                        if store.isShowingAuxSheet {
                            Divider().overlay(AgyTheme.hairline)
                            AuxWorkbenchSheet(store: store)
                                .frame(minWidth: 340, idealWidth: 410, maxWidth: 480)
                        }
                    }
                }
            } else {
                // iPhone: Full-bleed canvas + fast linear optical Gaussian blur backdrop + interactive floating drawer
                GeometryReader { geo in
                    let isOpen = store.isShowingSidebarDrawer
                    let isDragging = dragProgress != nil
                    let progress: CGFloat = dragProgress ?? (isOpen ? 1.0 : 0.0)
                    let safe = physicalSafeAreaInsets
                    let drawerTopPad = max(safe.top + 8, 56)
                    let drawerBottomPad = max(safe.bottom + 8, 32)
                    let drawerLeadingPad: CGFloat = 10
                    let resolvedDrawerWidth = min(drawerWidth, geo.size.width * 0.85)
                    let backdropTintMax: Double = colorScheme == .dark ? 0.36 : 0.16
                    let linearBlurAnim: Animation? = isDragging
                        ? nil
                        : .linear(duration: isOpen ? 0.20 : 0.16)
                    let drawerSlideAnim: Animation? = isDragging
                        ? nil
                        : .spring(response: 0.28, dampingFraction: 0.88)

                    ZStack(alignment: .leading) {
                        AgyTheme.canvas
                            .ignoresSafeArea()

                        // Main chat canvas subtly recedes in depth while the hardware Gaussian layer blurs above it
                        ChatCanvasView(store: store, showDrawerButton: true)
                            .frame(width: geo.size.width, height: geo.size.height)
                            .scaleEffect(1.0 - 0.028 * progress)
                            .allowsHitTesting(!isOpen && !isDragging)
                            .animation(linearBlurAnim, value: isOpen)

                        // Fast linear hardware-accelerated diffused Gaussian blur backdrop (0pt <-> 38pt at 120Hz)
                        LinearGaussianBackdropView(
                            blurRadius: maxBackdropBlurRadius * progress,
                            tintColor: .black,
                            tintOpacity: backdropTintMax * Double(progress),
                            saturation: colorScheme == .dark ? 1.18 : 1.12
                        )
                        .contentShape(Rectangle())
                        .allowsHitTesting(isOpen)
                        .accessibilityLabel("关闭侧边栏")
                        .accessibilityAddTraits(.isButton)
                        .accessibilityHidden(!isOpen)
                        .onTapGesture {
                            closeDrawer()
                        }
                        .animation(linearBlurAnim, value: isOpen)

                        // Floating Sidebar Drawer in its own animated container so both insertion and removal slide smoothly
                        ZStack(alignment: .leading) {
                            if isOpen || isDragging {
                                WorkspaceSidebarView(store: store)
                                    .frame(
                                        width: resolvedDrawerWidth,
                                        height: max(320, geo.size.height - drawerTopPad - drawerBottomPad)
                                    )
                                    .background(AgyTheme.sidebarBackground)
                                    .clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 26, style: .continuous)
                                            .strokeBorder(AgyTheme.hairline, lineWidth: 0.9)
                                    )
                                    .shadow(
                                        color: .black.opacity(colorScheme == .dark ? 0.48 : 0.20),
                                        radius: 28,
                                        x: 8,
                                        y: 4
                                    )
                                    .padding(.top, drawerTopPad)
                                    .padding(.bottom, drawerBottomPad)
                                    .padding(.leading, drawerLeadingPad)
                                    .offset(x: -(resolvedDrawerWidth + drawerLeadingPad + 16) * (1.0 - progress))
                                    .opacity(Double(min(1.0, progress * 1.4 + 0.15)))
                                    .transition(.asymmetric(
                                        insertion: .move(edge: .leading).combined(with: .opacity),
                                        removal: .move(edge: .leading).combined(with: .opacity)
                                    ))
                            }
                        }
                        .animation(drawerSlideAnim, value: isOpen)
                    }
                    .frame(width: geo.size.width, height: geo.size.height)
                    .simultaneousGesture(
                        DragGesture(minimumDistance: 14, coordinateSpace: .local)
                            .onChanged { value in
                                let dx = value.translation.width
                                let dy = value.translation.height
                                guard abs(dx) > abs(dy) * 1.15 else { return }

                                if isOpen {
                                    // Swipe left anywhere to linearly unblur & dismiss drawer
                                    if dx < 0 || dragProgress != nil {
                                        let next = max(0.0, min(1.0, 1.0 + dx / resolvedDrawerWidth))
                                        dragProgress = next
                                    }
                                } else {
                                    // Swipe right from left screen edge (<= 24pt) to linearly blur & reveal drawer
                                    if value.startLocation.x <= 24 && dx > 0 {
                                        let next = max(0.0, min(1.0, dx / resolvedDrawerWidth))
                                        dragProgress = next
                                    }
                                }
                            }
                            .onEnded { value in
                                guard let current = dragProgress else { return }
                                let predictedDx = value.predictedEndTranslation.width
                                let shouldOpen: Bool
                                if isOpen {
                                    shouldOpen = current > 0.42 && predictedDx > -120
                                } else {
                                    shouldOpen = current > 0.32 || predictedDx > 110
                                }
                                dragProgress = nil
                                if store.isShowingSidebarDrawer != shouldOpen {
                                    store.isShowingSidebarDrawer = shouldOpen
                                    AgyHaptics.lightTap()
                                }
                            }
                    )
                }
                .ignoresSafeArea(.container, edges: .all)
                .sheet(isPresented: $store.isShowingAuxSheet) {
                    AuxWorkbenchSheet(store: store)
                }
            }
        }
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .sheet(isPresented: $store.isShowingPairingSheet) {
            PairingSheetView(store: store)
        }
        .sheet(isPresented: $store.isShowingSettingsSheet) {
            HostSettingsView(store: store)
        }
        .sheet(item: $store.previewFileRequest) { req in
            FilePreviewSheet(store: store, request: req)
        }
    }

    private func closeDrawer() {
        dragProgress = nil
        store.isShowingSidebarDrawer = false
    }
}
