import SwiftUI
import UIKit

public struct RootNavigationView: View {
    @Bindable var store: AgyAppStore
    @Environment(\.horizontalSizeClass) private var sizeClass

    private let drawerWidth: CGFloat = 312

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
                // iPhone: True physical edge-to-edge full-screen canvas + Dynamic-Island & Corner-Safe Floating Drawer
                GeometryReader { geo in
                    let isOpen = store.isShowingSidebarDrawer
                    let safe = physicalSafeAreaInsets
                    let drawerTopPad = max(safe.top + 8, 56)
                    let drawerBottomPad = max(safe.bottom + 8, 32)
                    let drawerLeadingPad: CGFloat = 10

                    ZStack(alignment: .leading) {
                        AgyTheme.canvas
                            .ignoresSafeArea()

                        ChatCanvasView(store: store, showDrawerButton: true)
                            .frame(width: geo.size.width, height: geo.size.height)
                            .scaleEffect(isOpen ? 0.968 : 1.0)
                            .clipShape(RoundedRectangle(cornerRadius: isOpen ? 32 : 0, style: .continuous))
                            .allowsHitTesting(!isOpen)

                        if isOpen {
                            Color.black
                                .opacity(0.52)
                                .ignoresSafeArea()
                                .onTapGesture {
                                    closeDrawer()
                                }
                                .transition(.opacity)

                            WorkspaceSidebarView(store: store)
                                .frame(
                                    width: min(drawerWidth, geo.size.width * 0.85),
                                    height: max(320, geo.size.height - drawerTopPad - drawerBottomPad)
                                )
                                .background(AgyTheme.sidebarBackground)
                                .clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 26, style: .continuous)
                                        .strokeBorder(AgyTheme.hairline, lineWidth: 0.9)
                                )
                                .shadow(color: .black.opacity(0.42), radius: 28, x: 10, y: 4)
                                .padding(.top, drawerTopPad)
                                .padding(.bottom, drawerBottomPad)
                                .padding(.leading, drawerLeadingPad)
                                .transition(.move(edge: .leading).combined(with: .opacity))
                        }
                    }
                    .frame(width: geo.size.width, height: geo.size.height)
                    .animation(.spring(response: 0.32, dampingFraction: 0.86), value: isOpen)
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
        withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
            store.isShowingSidebarDrawer = false
        }
    }
}
