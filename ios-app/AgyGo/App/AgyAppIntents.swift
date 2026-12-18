import Foundation
import AppIntents

@available(iOS 18.0, *)
public struct StartAgentTaskIntent: AppIntent {
    public static let title: LocalizedStringResource = "向 Antigravity 派发任务"
    public static let description = IntentDescription("通过语音、Siri 或 Action Button 直接在远程开发机上发起新对话任务")
    public static let openAppWhenRun: Bool = true

    @Parameter(title: "任务指令")
    public var prompt: String

    public init() {}
    public init(prompt: String) {
        self.prompt = prompt
    }

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        UserDefaults.standard.set(prompt, forKey: "agy.pending.intent.prompt")
        return .result(dialog: "正在向你的 Antigravity 宿主机发送指令：\(prompt)")
    }
}

@available(iOS 18.0, *)
public struct AgyAppShortcutsProvider: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: StartAgentTaskIntent(),
            phrases: [
                "用 \(.applicationName) 派发开发任务",
                "Ask \(.applicationName) to run a task"
            ],
            shortTitle: "派发开发任务",
            systemImageName: "terminal"
        )
    }
}
