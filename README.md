# Agy Go — Native Antigravity iOS Remote Companion

随时随地在 iPhone / iPad 上安全直连家中或办公室的 Antigravity 开发机，实时同步桌面会话、120Hz 流式阅读推理与代码、审阅 Git Diff、操控交互式 PTY 终端、审批高危命令（支持 Face ID），并通过灵动岛与零知识加密推送掌握进度。

## 仓库结构

- `proto/agy/remote/v1/` — 统一 ConnectRPC / Protobuf 协议契约
- `bridge-node/` — 宿主机守护进程（ACP `agy acp` + 官方 `ConversationService` + 桌面 `transcript.jsonl` 实时镜像 + Git Diff + PTY + SQLite WAL Event Store + Bonjour `_agy-remote._tcp` + TLS 1.3 SPKI Pinning + E2EE Relay 桥接）
- `relay-edge/` — 零知识 E2EE 中继与 APNs 加密推送网关（支持本机 Node 运行与 Cloudflare Workers Durable Objects 部署）
- `macos-menubar/` — macOS SwiftUI Menu Bar 伴侣应用（二维码展示、防休眠 `IOPMAssertion`、状态监控）
- `ios-app/` — 原生 Swift 6 + SwiftUI iOS / iPadOS 客户端（含 Live Activity 灵动岛扩展、NotificationService E2EE 本地解密扩展、App Intents、Smart Multipath 多路径切换引擎与单元测试）

## 快速启动

1. **启动宿主机 Bridge（连接真实 `agy acp`）**：
   ```bash
   make bridge
   ```
   或使用交互演示流模式（无需消耗外部额度，便于完整测试审批、Diff 与终端）：
   ```bash
   make bridge-demo
   ```

2. **生成并运行 iOS App（Xcode 16+ / iOS 18+ / Liquid Glass iOS 26+）**：
   ```bash
   make ios-gen
   open ios-app/AgyGo.xcodeproj
   ```

3. **运行全栈自动化测试**：
   ```bash
   make test-backend
   make macos-build
   make ios-test
   ```
