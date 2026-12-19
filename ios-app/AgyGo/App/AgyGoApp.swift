import SwiftUI
import UserNotifications

@main
struct AgyGoApp: App {
    @State private var store = AgyAppStore()
    @Environment(\.scenePhase) private var scenePhase

    init() {
        registerNotificationCategories()
    }

    var body: some Scene {
        WindowGroup {
            RootNavigationView(store: store)
                .tint(AgyTheme.accent)
                .onOpenURL { url in
                    handleDeepLink(url)
                }
                .onChange(of: scenePhase) { _, newPhase in
                    if newPhase == .active {
                        Task { await store.handleSceneDidBecomeActive() }
                    }
                }
                .task {
                    if let pending = UserDefaults.standard.string(forKey: "agy.pending.intent.prompt"), !pending.isEmpty {
                        UserDefaults.standard.removeObject(forKey: "agy.pending.intent.prompt")
                        store.composerText = pending
                        await store.sendCurrentPrompt()
                    }
                }
        }
    }

    private func registerNotificationCategories() {
        let approveOnce = UNNotificationAction(
            identifier: "AGY_APPROVE_ONCE",
            title: "批准执行",
            options: [.authenticationRequired]
        )
        let deny = UNNotificationAction(
            identifier: "AGY_DENY",
            title: "拒绝",
            options: [.destructive]
        )
        let approvalCategory = UNNotificationCategory(
            identifier: "AGY_TOOL_APPROVAL",
            actions: [approveOnce, deny],
            intentIdentifiers: [],
            options: []
        )
        UNUserNotificationCenter.current().setNotificationCategories([approvalCategory])
    }

    private func handleDeepLink(_ url: URL) {
        guard url.scheme == "agygo" else { return }
        if url.host == "conversation", let convId = url.pathComponents.dropFirst().first {
            Task { await store.selectConversation(convId, startStream: true) }
        } else if url.host == "aux", let tabRaw = url.pathComponents.dropFirst().first,
                  let tab = AuxWorkbenchTab(rawValue: tabRaw) {
            store.activeAuxTab = tab
            store.isShowingAuxSheet = true
        } else if url.host == "settings" {
            store.isShowingSettingsSheet = true
        } else if url.host == "pair" {
            Task { await store.handlePairingDeepLink(url) }
        } else if url.host == "pairing" {
            store.isShowingPairingSheet = true
        }
    }
}
