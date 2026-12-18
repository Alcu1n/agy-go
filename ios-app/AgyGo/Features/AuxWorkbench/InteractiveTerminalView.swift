import SwiftUI

/// Strips ANSI CSI/OSC/charset control sequences into clean terminal output.
public enum AnsiTerminalRenderer {
    private static let ansiRegex: NSRegularExpression? = {
        let esc = "\u{001B}"
        let bel = "\u{0007}"
        let pattern = "\(esc)(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^\\\(bel)\(esc)]*(?:\(bel)|\(esc)\\\\)|\\([0-9A-Za-z]|[=>])"
        return try? NSRegularExpression(pattern: pattern)
    }()

    public static func render(_ raw: String) -> String {
        var text = raw.replacingOccurrences(of: "\r\n", with: "\n")
        if let regex = ansiRegex {
            let range = NSRange(text.startIndex..., in: text)
            text = regex.stringByReplacingMatches(in: text, range: range, withTemplate: "")
        }
        // Remove standalone carriage-return line rewrites (e.g. zsh prompt % redraw)
        text = text.replacingOccurrences(of: "\u{0007}", with: "")
        text = text.replacingOccurrences(of: "\r", with: "")
        return text
    }
}

public struct InteractiveTerminalView: View {
    @Bindable var store: AgyAppStore
    @State private var commandInput: String = ""
    @State private var ctrlSticky: Bool = false

    public var body: some View {
        VStack(spacing: 0) {
            // Terminal session switcher
            HStack(spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(store.terminals) { term in
                            let selected = store.activeTerminalId == term.id
                            Button {
                                store.attachTerminal(term.id)
                                AgyHaptics.lightTap()
                            } label: {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(term.running ? AgyTheme.success : Color.secondary)
                                        .frame(width: 6, height: 6)
                                    Text(term.title)
                                        .font(AgyTheme.monoSmall)
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .foregroundStyle(selected ? .white : .primary)
                                .background(selected ? AgyTheme.accent : AgyTheme.elevatedSurface, in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                Button {
                    Task { await store.createTerminal() }
                } label: {
                    Image(systemName: "plus")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.primary)
                        .frame(width: 30, height: 30)
                        .background(AgyTheme.elevatedSurface, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("新建终端")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(AgyTheme.surface)

            Divider().overlay(AgyTheme.hairline)

            // Terminal PTY Output Canvas
            ScrollViewReader { proxy in
                ScrollView {
                    let rendered = AnsiTerminalRenderer.render(store.terminalOutputLog)
                    Text(rendered.isEmpty ? "正在连接宿主机 PTY 伪终端...\n" : rendered)
                        .font(.system(size: 12.5, weight: .regular, design: .monospaced))
                        .foregroundStyle(Color(red: 0.88, green: 0.92, blue: 0.96))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                        .padding(12)
                        .id("TERM_END")
                }
                .background(Color(red: 0.045, green: 0.055, blue: 0.075))
                .onChange(of: store.terminalOutputLog.count) { _, _ in
                    proxy.scrollTo("TERM_END", anchor: .bottom)
                }
            }

            Divider().overlay(AgyTheme.hairline)

            // Mobile Terminal Accessory Key Bar
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    keyCap("Ctrl", active: ctrlSticky) {
                        ctrlSticky.toggle()
                        AgyHaptics.lightTap()
                    }
                    keyCap("Ctrl+C", tint: AgyTheme.danger) {
                        Task { await store.sendTerminalSignal("SIGINT") }
                        AgyHaptics.mediumTap()
                    }
                    keyCap("Tab") { sendRaw("\t") }
                    keyCap("Esc") { sendRaw("\u{001B}") }
                    keyCap("↑") { sendRaw("\u{001B}[A") }
                    keyCap("↓") { sendRaw("\u{001B}[B") }
                    keyCap("|") { commandInput += "|" }
                    keyCap("~") { commandInput += "~" }
                    keyCap("git status") { sendLine("git status") }
                    keyCap("clear") { sendLine("clear") }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
            }
            .background(AgyTheme.surface)

            // Command Input Row
            HStack(spacing: 8) {
                Text("$")
                    .font(AgyTheme.monoFont.weight(.bold))
                    .foregroundStyle(AgyTheme.accent)
                TextField("输入 Shell 命令并回车...", text: $commandInput)
                    .font(AgyTheme.monoFont)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.send)
                    .onSubmit {
                        submitCommand()
                    }
                Button {
                    submitCommand()
                } label: {
                    Image(systemName: "return")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                        .frame(width: 32, height: 30)
                        .background(AgyTheme.accent, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(AgyTheme.elevatedSurface)
        }
        .task {
            if store.terminals.isEmpty {
                await store.loadTerminals()
            }
        }
    }

    private func submitCommand() {
        let cmd = commandInput
        commandInput = ""
        if ctrlSticky && cmd.count == 1, let ascii = cmd.lowercased().first?.asciiValue, ascii >= 97 && ascii <= 122 {
            ctrlSticky = false
            let ctrlChar = String(UnicodeScalar(ascii - 96))
            sendRaw(ctrlChar)
            return
        }
        ctrlSticky = false
        sendLine(cmd)
    }

    private func sendLine(_ line: String) {
        Task { await store.sendTerminalInput("\(line)\r") }
    }

    private func sendRaw(_ raw: String) {
        Task { await store.sendTerminalInput(raw) }
    }

    private func keyCap(_ label: String, active: Bool = false, tint: Color? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(AgyTheme.monoSmall)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .foregroundStyle(active ? .white : (tint ?? .primary))
                .background(
                    active ? AgyTheme.accent : (tint?.opacity(0.14) ?? AgyTheme.elevatedSurface),
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
        }
        .buttonStyle(.plain)
    }
}
