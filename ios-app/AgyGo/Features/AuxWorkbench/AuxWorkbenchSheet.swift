import SwiftUI

public struct AuxWorkbenchSheet: View {
    @Bindable var store: AgyAppStore
    @Environment(\.dismiss) private var dismiss
    @State private var nestedPreviewRequest: FilePreviewRequest?

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("工作台", selection: $store.activeAuxTab) {
                    ForEach(AuxWorkbenchTab.allCases) { tab in
                        Label(tab.rawValue, systemImage: tab.systemImage).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)

                Divider().overlay(AgyTheme.hairline)

                Group {
                    switch store.activeAuxTab {
                    case .files:
                        FileBrowserView(store: store) { req in
                            nestedPreviewRequest = req
                        }
                    case .diff:
                        DiffReviewView(store: store)
                    case .terminal:
                        InteractiveTerminalView(store: store)
                    case .artifacts:
                        ArtifactsBrowserView(store: store)
                    case .agents:
                        SubagentsMonitorView(store: store)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .navigationTitle("工作台 · \(store.activeProject?.name ?? "Workspace")")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .sheet(item: $nestedPreviewRequest) { req in
                FilePreviewSheet(store: store, request: req)
            }
        }
        .presentationDetents([.large])
    }
}
