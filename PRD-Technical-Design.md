# Agy Go — 原生 Antigravity iOS Remote App 产品需求与技术开发文档（PRD & TDD）

| 文档属性 | 内容 |
| :--- | :--- |
| **项目代号** | **Agy Go**（Antigravity Native iOS Remote Companion） |
| **文档版本** | v1.0（立项与工程基线版） |
| **关联调研报告** | [Antigravity-iOS-Remote-Architecture.md](./Antigravity-iOS-Remote-Architecture.md) |
| **目标平台** | **客户端**：iOS 18+ / iPadOS 18+（原生适配 iOS 26/27 Liquid Glass）<br/>**宿主机**：macOS 14+（首期主力，提供 Menu Bar App + CLI）、Linux / Windows（CLI Daemon） |
| **核心定位** | 以零信任直连与极速原生体验，在 iPhone / iPad 上完整延展 PC 端 Antigravity 的 Agent 编程、审批、代码审阅、终端操控与多机编排能力 |

---

## 1. 项目背景与产品定位

### 1.1 项目背景与核心痛点

随着 AI Coding 进入 **Agentic 自主执行时代**（如 Google Antigravity 2.0、多子代理 Swarm、长时后台任务与自动化工作流），开发者的工作模式已从“持续敲键盘”转变为**“发起任务 → 异步巡检 → 审阅 Diff/计划 → 授权高危工具 → 验收结果”**。

然而，开发者离开工位后依然面临四大体验断层：
1. **桌面束缚与任务空转**：Agent 运行大型重构、测试套件或构建任务时，经常因一条终端命令权限确认（`WAITING_USER_ANSWER`）或架构决策追问而卡住，开发者一旦离开电脑，任务便陷入停滞。
2. **现有远程手段体验割裂**：
   - **Web/PWA 远程方案**：缺少 120Hz 原生流畅度、手势体系、系统触感、离线缓存、灵动岛实时状态、Face ID 高危二次确认以及稳定可靠的锁屏交互审批。
   - **VNC / 远程桌面 / CDP 镜像**：高带宽消耗、触控操作反人类、在 6.1 英寸屏幕上几乎无法阅读代码 Diff 或操作终端，且依赖桌面 UI 结构极易失效。
3. **跨网连接与 VPN 冲突顽疾**：传统远程工具要求用户手动配置内网穿透或常驻系统 VPN，但在 iOS 上系统仅允许同时激活一个 VPN（`NEPacketTunnelProvider`），与企业 VPN 或其他网络工具严重冲突；同时纯局域网/纯 Tailscale 方案又缺乏 App 杀后台后的实时推送能力。
4. **隐私与凭据安全焦虑**：开发者不愿将 Google OAuth Token、API Key 或私有商业源码明文托管到第三方云端中转服务器。

### 1.2 产品愿景与核心设计原则

**Agy Go** 致力于打造一款**“本地零信任、跨网无感切换、100% 对齐 PC 能力、具备 Apple 原生质感”**的 Antigravity 移动端伴侣应用。

- **原则 1：Desktop Parity, Mobile Native（能力对齐桌面，交互回归移动）**
  完整承接 PC 端 Antigravity 2.0 的会话、思考链、工具调用、审批、Git Diff、Artifacts、交互终端与 Subagent 监控，但用 iOS 原生抽屉、底部胶囊、触感菜单、灵动岛和手势进行彻底重构。
- **原则 2：Zero Token Handling & E2EE（凭据永不离机，全程端到端加密）**
  所有 Google 身份凭据、模型配额、代码库与沙箱执行均留在用户自己的 PC 宿主机内；移动端仅持有绑定该宿主机的设备公钥身份，任何经由公网中继的数据（含推送通知正文）均端到端加密。
- **原则 3：Offline-First & Zero-Drop Streaming（离线优先与零丢字续传）**
  本地 SQLite 持久化事件流，冷启动秒开；Wi-Fi 切 5G、进地铁断网或切回桌面，基于单调事件序号游标毫秒级无损补齐，不丢一个 Token。
- **原则 4：Protocol Resilience（协议弹性与长期可演进）**
  坚持以官方公开接口（`ConversationService` + 开放标准 `ACP`）和本地工作区标准能力为主干，通过宿主机 Adapter 隔离底层演进，不赌脆弱的私有 Hack，同时保留面向多 Agent 引擎的横向扩展能力。

### 1.3 目标用户与核心使用场景

| 用户画像 | 典型场景 | 核心诉求 |
| :--- | :--- | :--- |
| **重度 Antigravity 个人开发者** | 在家/办公室局域网内离开工位（倒咖啡、开会、沙发躺平），手机随时查看进展、审阅 Diff、批准终端命令 | <5ms 局域网极速直连、单手流畅审阅、不掉帧 |
| **移动办公 / 通勤工程师** | 外出通勤或出差时通过 5G 连接公司/家里 Mac Studio 持续派发 Bug 修复、跑测试、看部署日志 | 不抢占手机已有 VPN（嵌入式 Tailscale）、切网不断流、锁屏直接批准任务 |
| **多机 / 多项目技术负责人** | 同时管理多台开发机与多个并发 Agent/Swarm 任务，在 iPad 上做多任务巡检与 Plan/Artifact 审阅 | 多主机切换、Subagent 树状监控、iPad 三栏分屏与键盘快捷键 |

### 1.4 明确的非目标边界（Non-Goals）

为防止范围蔓延，首期至成熟期明确**不做**以下内容：
- **不做重型移动端 IDE**：不提供完整多标签代码编辑、LSP 自动补全或本地编译构建；代码模块定位为“高效阅读、Hunk 级 Diff 审阅、行级评论引用回传给 Agent”。
- **不做云端托管代码沙箱**：Agy Go 聚焦控制用户自有开发机（本地 Mac/PC 或自托管 Linux Devbox），不替代云端 IDE。
- **不以绕过安全策略为卖点**：严格遵循宿主机 Antigravity 的权限策略、沙箱边界与审批机制，绝不静默跳过高危操作确认。

---

## 2. 产品功能需求规范（PRD）

需求按优先级划分为 **P0（MVP 必选，可日用）**、**P1（对齐 PC 完整体验）**、**P2（跨网随行与系统级生态闭环）**、**P3（专业进阶与生态延展）**。

### 2.1 功能全景矩阵

| 模块 | 编号 | 功能点 | 优先级 | 核心验收标准（Acceptance Criteria） |
| :--- | :--- | :--- | :---: | :--- |
| **配对与多机管理** | F-01 | 扫码零信任配对（QR Code） | P0 | 手机扫描宿主机二维码，3 秒内完成公钥指纹绑定与首次握手，无需手动输入 IP 或密码 |
| | F-02 | 局域网自动发现（Bonjour） | P0 | 同 Wi-Fi 下自动发现已配对宿主机；路由器变更宿主机 IP 后无需重新配对即可自动重连 |
| | F-03 | 嵌入式 Tailscale 无冲突跨网连接 | P2 | App 内完成一次 Tailscale OAuth 授权，在不开启/不占用 iOS 系统 VPN 的前提下直连 Tailnet 宿主机；若系统 Tailscale 已运行则自动复用 |
| | F-04 | Smart Multipath 无感切网 | P2 | 模拟 Wi-Fi 关闭切换 5G，连接在 1.5s 内自动迁移至 Tailscale/Relay，流式输出零丢字、不中断 |
| | F-05 | 多宿主机管理与状态健康度 | P1 | 支持绑定多台开发机，展示各主机在线状态、当前链路类型（LAN/TS/Relay）、RTT、电量及防休眠开关 |
| **导航与项目管理** | F-06 | Projects / Workspaces 切换 | P0 | 列出宿主机所有工作区项目，显示 Git 当前分支与未提交变更计数，支持一键切换 |
| | F-07 | 会话列表与全量管理 | P0 | 与 PC 端 `ConversationService` 同步：新建、重命名、置顶、星标、归档、分组筛选、搜索、删除 |
| | F-08 | 桌面端会话实时同步镜像 | P1 | 在 PC 端 Antigravity 2.0 发起的会话，手机端 1 秒内可见并实时跟随进度，支持随时无缝接管输入 |
| | F-09 | Scheduled Tasks（定时/周期任务） | P3 | 查看、暂停、手动触发或新建宿主机的 Cron/Timer 后台调度任务 |
| **主对话画布** | F-10 | 120Hz 流式对话与富文本渲染 | P0 | 流畅渲染流式 Markdown、GFM 表格、LaTeX 数学公式、语法高亮代码块、文件引用链接，滚动无跳动掉帧 |
| | F-11 | 思考链（Thinking）折叠交互 | P0 | 推理过程默认以紧凑滚动摘要条呈现，点击可平滑展开/折叠完整思考内容，支持切换模型与 Thinking Level |
| | F-12 | Tool Call 结构化时间线 | P0 | 文件读写、搜索、命令执行、MCP 调用、子代理派发均以结构化卡片呈现，自动折叠冗余入参，点击展开详情 |
| | F-13 | 交互式权限审批与多选题 | P0 | 收到审批请求时在输入区上方弹出 Sticky Approval Bar，支持 `Approve` / `Always Allow` / `Deny` 及 `ask_question` 选项回复；高危命令支持 Face ID 锁 |
| | F-14 | `@` 上下文提及与 `/` 命令面板 | P1 | 输入 `@` 弹出实时模糊搜索（文件、目录、历史会话、终端、Rules、MCP）；输入 `/` 弹出带说明的 Slash Command 菜单 |
| | F-15 | 多模态附件与语音输入 | P1/P2 | 支持拍照/相册/截图涂鸦/文件上传（P1）；支持端侧低延迟语音转代码提示词（P2） |
| | F-16 | 中止生成与离线草稿队列 | P0 | 一键中止当前 Agent 运行（`RUN_STATE_CANCELLING`）；弱网发送的消息进入本地 Outbox 并在重连后幂等投递 |
| **辅助工作台（Aux Pane）** | F-17 | Files Changed（Git Diff 审阅） | P1 | 展示变更文件树与增删统计；支持 Unified/Split Diff、Tree-sitter 语法高亮、Hunk 导航及点击代码行一键“引用提问” |
| | F-18 | 原生交互式终端（PTY） | P1 | 完整 xterm-256color 终端附着与新建，支持自定义触控快捷键条（`Esc`/`Tab`/`Ctrl`/方向键）与手势缩放 |
| | F-19 | Artifacts 审阅与 Mermaid/HTML 预览 | P1 | 原生浏览会话产物（计划书/报告/图片），沙箱内无损渲染 Mermaid 图表与 HTML 辅助视图，支持对计划点击“Proceed / 反馈修改” |
| | F-20 | Subagents / Swarm & 后台任务 | P1 | 树状/卡片展示并发子代理状态、耗时与独立日志，支持查看或终止失控后台任务 |
| **系统生态闭环** | F-21 | Live Activities 与灵动岛 | P2 | 活跃会话自动常驻灵动岛显示当前阶段与工具名；遇到审批请求立即变色警示，轻点直达审批 |
| | F-22 | E2EE 后台推送与锁屏审批 | P2 | App 彻底关闭时，任务完成或等待审批触发本地解密推送，长按通知即可直接批准/拒绝 |
| | F-23 | App Intents / Action Button / Share | P2 | 支持 Action Button 语音创建任务、Spotlight 检索会话、系统 Share Sheet 将任意文件/截图直接发给指定项目 Agent |
| **宿主机配套与设置** | F-24 | macOS Menu Bar 控制端 | P1 | 宿主机状态栏常驻图标：展示连接设备、一键生成配对码、按需防休眠开关、Tailscale/Relay 状态、一键吊销设备 |
| | F-25 | 全局与项目级安全策略设置 | P1 | 查看/调整 Tool Execution Policy、Sandbox 开关、Allowlist/Denylist、Models & Usage 用量查询 |

### 2.2 移动端核心交互与信息架构（IA）

- **iPhone 布局范式（单手友好、零冗余 Chrome）**：
  - **主视图**：全屏沉浸式 Chat Canvas，顶部轻量状态胶囊集成“项目/会话标题 + 链路指示灯（`● LAN 3ms`）+ 辅助面板角标（如 `3 files · 1 term`）”。
  - **左滑 / 顶栏左侧**：弹出 Liquid Glass 侧边抽屉（主机切换、Projects、会话列表、Running 筛选、设置）。
  - **右滑 / 点击顶栏角标**：自底部或右侧滑出 **Auxiliary Sheet**，顶部 4 段分段控制器无缝切换 `Diff` / `Terminal` / `Artifacts` / `Agents`。
  - **底部悬浮区**：自适应增高的 Liquid Glass 输入胶囊（左侧附件/语音、中间输入框支持 `@`/`/`、右侧发送/中止）；当有待审批项时，审批卡片紧贴输入框上方锁定悬浮，确保无论浏览到历史消息哪一处都能一拇指完成批准。
- **iPad 布局范式（专业工作台）**：
  - 原生三栏 `NavigationSplitView`：左侧 Project & 会话导航 + 中间主对话画布 + 右侧可固定展开的 Auxiliary Inspector（边看 Diff/Terminal 边与 Agent 对话），完整支持外接键盘快捷键（`⌘K` 快速跳转、`⌘.` 中止运行、`⌘⇧D` 打开 Diff）。

---

## 3. 总体技术框架与技术路线

### 3.1 分层架构与职责边界

系统严格划分为 **四层、三大独立部署单元**，确保单一职责与协议解耦：

1. **宿主机单元：`Agy-Go Bridge`（Go 守护进程 + macOS SwiftUI Menu Bar 外壳）**
   - 唯一与本地 Antigravity 运行时、本地代码库、Git、PTY 和文件系统交互的可信边界。
   - 对上暴露统一、版本化的 `agy.remote.v1` ConnectRPC 接口；对下通过可插拔 Adapter 屏蔽底层 Agent 差异。
2. **公网可选单元：`Agy-Go Edge Relay`（极简无状态 E2EE 中继 + APNs 推送桥）**
   - 可由用户一键自托管（Cloudflare Workers / Fly.io / Docker），也可使用官方托管实例。
   - **绝不持有解密密钥、绝不落盘业务消息**，仅承担三项职责：密文双向转发、设备在线信令、触发加密 APNs/ActivityKit Push。
3. **移动端单元：`Agy Go iOS`（Swift 6 + SwiftUI 全原生 App + 4 个系统 Extension）**
   - 负责多路径连接调度、端到端加解密、本地 SQLite 事件溯源缓存、120Hz 原生渲染与 Apple 生态集成。

### 3.2 技术栈最终选型锁定

| 领域 | 选定技术 / 开源库 | 弃用备选 | 核心决策依据 |
| :--- | :--- | :--- | :--- |
| **宿主机守护进程** | **Go 1.24+**（`connect-go`, `creack/pty`, `fsnotify`, `modernc.org/sqlite`） | Node.js / Python | 单文件静态分发无运行时依赖；低内存常驻（<30MB）；与 Tailscale `tsnet` 同语言生态无缝嵌入 |
| **macOS 桌面伴侣** | **SwiftUI MenuBarExtra**（内嵌或守护 `agy-bridge` 二进制） | Electron | 内存占用 <20MB，原生调用 `IOPMAssertion` 防休眠、`SMAppService` 开机自启与系统通知 |
| **跨端协议与序列化** | **Protobuf 3 + ConnectRPC**（`buf` 工具链、`connect-go`、`connect-swift`） | 纯 JSON WebSocket / GraphQL | 与 Antigravity 语言服务器原生协议同源；强类型契约杜绝端侧漂移；原生支持流式传输与 HTTP/2/3 |
| **局域网发现与传输** | **Apple `Network.framework`**（`NWBrowser`/`NWListener`/QUIC/TLS 1.3） | `URLSession` + 手动 IP / MultipeerConnectivity | 系统级 Bonjour + AWDL 点对点支持；直接挂钩 TLS 公钥指纹校验；支持 HTTP/3 消除队头阻塞 |
| **跨网 VPN 穿透** | **嵌入式 `tailscale/libtailscale` (`TailscaleKit`)** + 系统 Tailscale 自动探测 | 强制装 Tailscale App / 自研打洞 | **不抢占 iOS 唯一 VPN 槽位**是决定性优势；成熟的 WireGuard + DERP 全球穿透基础设施 |
| **iOS 应用框架** | **Swift 6（严格并发）+ SwiftUI + `@Observable` + Actor** | React Native / Flutter / TCA | 120Hz 原生流式性能、Liquid Glass 与 ActivityKit/AppIntents 零桥接损耗；比 TCA 更适合高频流式数据 |
| **流式 Markdown** | **`Microsoft/SwiftStreamingMarkdown`**（辅以 `apple/swift-markdown` AST 块冻结） | `WKWebView` 全页渲染 | 避免 WebView 内存膨胀与滚动割裂，原生支持增量流式、LaTeX 与代码块 |
| **代码高亮与 Diff** | **`SwiftTreeSitter` + `Runestone`（或 `CodeEditSourceEditor`）+ `HighlightSwift`** | 正则高亮 / Web Monaco | Tree-sitter 增量 AST 渲染超大文件零卡顿，内存可控 |
| **原生交互终端** | **`SwiftTerm`** | `xterm.js` in WebView | 原生 CoreText/Metal 绘制、真彩色、极低输入延迟、与 iOS 软键盘完美融合 |
| **本地数据库** | **`GRDB.swift`（SQLite WAL + FTS5）** | SwiftData / CoreData | 对高频 Append-only Event 写入、复合游标查询、FTS5 全文检索控制力更强且性能可预期 |

### 3.3 技术路线演进策略（三步走战略）

1. **阶段一（协议与局域网核心闭环）**：跑通 `Agy-Go Bridge`（Go）+ `RemoteControlService`（ConnectRPC）+ iOS 局域网 Bonjour/TLS 扫码直连 + 核心聊天/审批/离线缓存，确保 4 周内形成“在家每天能用”的可用 MVP。
2. **阶段二（PC 2.0 完整生产力对齐）**：补齐 Git Diff、SwiftTerm 终端、Artifacts/Mermaid、`@`/`/` 上下文、Subagents 监控与桌面会话实时镜像，让手机端具备独立审阅与排障能力。
3. **阶段三（全天候跨网随行与 Apple 生态爆发）**：合入 `TailscaleKit` + Smart Multipath 切网引擎 + E2EE Relay & APNs 锁屏审批 + 灵动岛 + 语音/Action Button，形成行业标杆级移动 Agent 体验。

---

## 4. 可扩展 Monorepo 目录脚手架

采用 **协议优先（Schema-First）、清晰分层、高内聚低耦合的 Monorepo 结构**。随着功能迭代，新增 Agent 适配器、传输轨道或 iOS 能力模块均可按约定横向挂载，无需推翻既有目录。

```text
agy-go/
├── README.md
├── Makefile                          # 一键命令：proto 代码生成、跨平台编译、测试、打包
├── buf.yaml                          # Buf Protobuf 规范检查与破坏性变更检测
├── buf.gen.yaml                      # 自动同时生成 Go (connect-go) 与 Swift (connect-swift) 契约
│
├── docs/                             # 架构、PRD、安全模型、协议规范与 ADR 决策记录
│   ├── PRD-Technical-Design.md
│   ├── Antigravity-iOS-Remote-Architecture.md
│   ├── protocol/                     # 协议版本演进、错误码字典、E2EE 加密握手规范
│   └── adr/                          # Architecture Decision Records（重大技术决策留痕）
│
├── proto/                            # 【单一真相源】全系统通信契约（支持多版本并行演进）
│   └── agy/
│       └── remote/
│           └── v1/
│               ├── service.proto     # RemoteControlService 主服务定义
│               ├── conversation.proto# 项目、会话、配置模型
│               ├── events.proto      # Append-only 事件信封与流式载荷
│               ├── approval.proto    # 工具权限审批、风险分级、多选题模型
│               ├── workspace.proto   # Git Diff、文件树、@Mention 检索、Artifacts
│               └── terminal.proto    # PTY 双向流与窗口尺寸控制
│
├── bridge-go/                        # 【PC 宿主机守护进程】跨平台 Go 核心（macOS/Linux/Windows）
│   ├── go.mod
│   ├── cmd/
│   │   └── agy-bridge/               # CLI 入口（start / pair / status / revoke / doctor）
│   ├── gen/                          # Buf 自动生成的 Go ConnectRPC 桩代码（只读）
│   └── internal/
│       ├── config/                   # 配置加载、宿主机身份密钥与配对设备信任库
│       ├── security/                 # TLS 自签证书签发、SPKI 指纹、设备鉴权中间件、E2EE 封装
│       ├── transport/                # 多轨接入监听器（统一挂载同一套 ConnectRPC Handler）
│       │   ├── lan/                  # 本地 TLS + HTTP2/3 监听 + Bonjour/mDNS 广播
│       │   ├── tailscale/            # 宿主机侧 tsnet 嵌入式节点 或 tailscale serve 协同
│       │   └── relay/                # 反向出站至 E2EE Relay 与 APNs 加密通知触发器
│       ├── gateway/                  # ConnectRPC Service 实现、背压控制、多客户端广播中心
│       ├── eventstore/               # SQLite WAL Append-only Event Log、游标回放、幂等去重
│       ├── adapter/                  # 【核心可扩展点】Agent 引擎适配器接口（Adapter Pattern）
│       │   ├── interface.go          # 统一 AgentRuntime 接口（可随时横向扩展新 Agent）
│       │   ├── antigravity/          # 主适配器：官方 ConversationService + ACP (agy) 驱动
│       │   ├── transcript/           # 只读镜像器：fsnotify 监听本地 brain/<id> 与 Artifacts
│       │   └── acp_generic/          # 预留扩展：通用 ACP Agent（Claude Code / Codex 等）
│       ├── workspace/                # 本地工程引擎：Git Diff 解析、Worktree 追踪、模糊文件检索
│       ├── pty/                      # 跨平台 PTY 管理器（creack/pty + 环形缓冲区 + 会话复连）
│       └── risk/                     # 静态命令/路径风险评估器（标注 HIGH 风险触发手机 Face ID）
│
├── macos-menubar/                    # 【macOS 伴侣壳】轻量 SwiftUI Menu Bar 应用（可选打包）
│   ├── AgyBridgeApp/                 # 状态栏 UI、二维码展示弹窗、已配对设备管理
│   └── PowerManager/                 # IOPMAssertion 按需防休眠、SMAppService 开机自启
│
├── relay-edge/                       # 【极简无状态公网中继】可一键自托管（Cloudflare Workers / Go）
│   ├── wrangler.jsonc                # Cloudflare Workers + Durable Objects 零运维部署配置
│   ├── src/
│   │   ├── relay_room.ts             # 单主机密文转发房间（仅转发不透明密文帧）
│   │   └── push_dispatcher.ts        # Apple APNs HTTP/2 推送与 Live Activity Token 投递
│   └── docker/                       # 自建服务器 Docker 部署方案（无厂商锁定）
│
├── ios-app/                          # 【iOS / iPadOS 全原生客户端】Swift 6 + SwiftUI
│   ├── AgyGo.xcodeproj               # App 主工程配置、Capabilities、Signing
│   ├── App/                          # App 入口、路由导航（iPhone/iPad 自适应）、全局生命周期
│   ├── Features/                     # 按业务域垂直拆分的界面模块（易于多人并行开发与增删）
│   │   ├── Pairing/                  # 扫码配对、局域网发现引导、Tailscale 授权向导
│   │   ├── HostWorkspace/            # 多主机切换、Project 列表、会话列表与筛选
│   │   ├── ChatCanvas/               # 主对话画布、Composer、@/`/` 面板、Sticky Approval
│   │   ├── AuxWorkbench/             # Auxiliary Sheet（Diff / Terminal / Artifacts / Subagents）
│   │   └── Settings/                 # 宿主机策略、配额监控、Face ID 开关、链路诊断
│   ├── Extensions/                   # iOS 系统级扩展 Target
│   │   ├── LiveActivityWidget/       # ActivityKit 灵动岛与锁屏实时状态组件
│   │   ├── NotificationService/      # E2EE 推送密文在端侧本地解密（UNNotificationServiceExtension）
│   │   ├── ShareExtension/           # 跨 App 分享文件/报错截图至指定会话
│   │   └── AppIntentsExtension/      # Siri / Action Button / Shortcuts / Spotlight
│   └── Packages/                     # 本地 SPM 核心基础包（强边界隔离，便于独立单测）
│       ├── AgyProtocol/              # Buf 生成的 Swift Protobuf + connect-swift 封装
│       ├── AgyTransport/             # Smart Multipath 引擎（Bonjour + TailscaleKit + Relay）
│       ├── AgyCrypto/                # CryptoKit（X25519 / ChaCha20-Poly1305 / SPKI Pinning / Keychain）
│       ├── AgyPersistence/           # GRDB.swift SQLite WAL Event Store、FTS5、Outbox
│       ├── AgyDomain/                # @Observable 状态树、StreamCoalescerActor、状态机
│       ├── AgyMarkdown/              # 流式 Markdown/LaTeX 渲染器与块级冻结引擎
│       ├── AgyCodeDiff/              # SwiftTreeSitter + Runestone/CodeEdit Diff 视图组件
│       ├── AgyTerminal/              # SwiftTerm 封装与移动端快捷键条
│       └── AgyDesignSystem/          # Liquid Glass 令牌、排版、动效规范与 Haptics
│
└── scripts/                          # 工程自动化脚本
    ├── build-libtailscale-xcframework.sh  # 构建/拉取 TailscaleKit XCFramework
    ├── dev-bootstrap.sh              # 本地联调环境一键拉起（Bridge + 模拟测试流）
    └── e2e-smoke.sh                  # 端到端协议与回归冒烟测试入口
```

### 脚手架演进约定
- **横向扩展新 Agent**：只需在 `bridge-go/internal/adapter/` 下实现 `AgentRuntime` 接口，iOS 端与协议层零改动。
- **横向扩展新传输通道**（如未来引入 `iroh` P2P 或 WebRTC DataChannel）：只需在 `bridge-go/internal/transport/` 与 `ios-app/Packages/AgyTransport/` 各新增一个实现 `TransportProvider` 协议的插件，接入多路径竞速器即可。
- **横向扩展 iOS 新功能页**：在 `ios-app/Features/` 下新增独立文件夹并依赖 `Packages/`，避免视图层相互耦合。

---

## 5. 核心模块技术方案设计

> 本节聚焦各核心模块的架构机理、数据流转、状态机、关键边界与异常处理策略，作为后续编码实现的直接蓝图（不含具体业务源码）。

### 模块 1：PC 宿主机 `Agy-Go Bridge` 与双模协议适配层

#### 1.1 双模适配机制（Control Plane + Data Plane）
宿主机 Bridge 承担将 Antigravity 复杂本地生态规整为移动端友好数据流的职责：
- **会话与元数据通道（Official ConnectRPC）**：
  - 自动发现本地运行中的 Antigravity Language Server 地址与 CSRF 凭据（遵循官方公开的 `product.v1.ConversationService` 约定），实现会话增删改查、置顶/星标/归档/分组及运行态与桌面端 100% 同步。
- **交互与审批执行通道（Standard ACP）**：
  - 针对移动端主动发起或接管的交互轮次，通过标准 **ACP（JSON-RPC 2.0）** 驱动本地 `agy` 运行时，直接订阅结构化的 `agent_message_chunk`、`thoughts`、`tool_call` 与 `permission_request`。
  - 当权限门控触发时，ACP 挂起工具执行并进入 `WAITING_USER_ANSWER`，Bridge 同步写入 Event Store 并向所有在线移动端广播审批事件；若无移动端在线，立即经由加密推送网关下发 APNs 审批通知。
- **桌面端实时镜像通道（只读 Transcript & Artifacts Watcher）**：
  - 利用 `fsnotify` 增量 tail 本地 `<appDataDir>/brain/<conversation-id>/transcript.jsonl` 与产物目录。
  - 当用户在 PC 桌面端 Antigravity 2.0 界面中发消息或触发子代理时，镜像器将新增记录解析为统一的 `AgentEventEnvelope` 写入 Event Store，实时推送到手机端，消除“桌面和手机各聊各的”割裂感。
  - 做好**去重归并**：凡经由 Bridge 自身 ACP 发出的事件已带唯一 ID，镜像器自动跳过重复回写。

#### 1.2 本地工作区增强引擎
- **Git & Diff 引擎**：监听项目目录与 `.git/index` / `HEAD` 变更，提供两阶段懒加载接口——阶段一仅下发变更文件列表与增删行数摘要（极省流量）；阶段二按用户点击按需拉取单文件 Unified Hunk Diff，并标注 Git Worktree 上下文。
- **PTY 终端管理**：基于 `creack/pty` 托管持久化伪终端会话，内存维护每会话 5,000 行环形输出缓冲（Ring Buffer）。手机断开重连或旋转屏幕触发窗口尺寸变更（`cols × rows`）时，自动下发回溯快照并通知底层进程 `SIGWINCH`。
- **静态风险分级器（Risk Classifier）**：在审批请求发出前，基于规则引擎对命令字符串、目标文件路径与网络域名打标（`LOW` / `MEDIUM` / `HIGH`），如命中破坏性删除、强推 Git、越界路径写入或敏感环境变量访问，强制标记 `require_biometric = true` 交由 iOS 端触发 Face ID。

#### 1.3 宿主机保活与异常韧性
- macOS 伴侣端通过 `IOPMAssertionCreateWithName` 实现**按需防休眠**：仅在存在活跃运行中 Agent 会话（`RUN_STATE_RUNNING`）或移动端已连接且用户开启“远程值守”时阻止系统睡眠，避免合盖失联的同时兼顾笔记本电池寿命。

---

### 模块 2：统一通信协议与事件溯源机制（Event Sourcing）

#### 2.1 状态机与单调游标设计
移动端网络天然不稳定，传统“无状态推送”必然导致切换网络或切后台时丢字、丢审批弹窗。因此全链路采用 **Per-Conversation Append-Only Event Log**：

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Running: SendPrompt (带 client_msg_id 幂等键)
    Running --> WaitingApproval: Tool 触发权限门控 (写 Event + 发 APNs)
    WaitingApproval --> Running: SubmitApproval (Approve / Deny)
    Running --> WaitingAnswer: Agent 触发 ask_question
    WaitingAnswer --> Running: AnswerQuestion
    Running --> Cancelling: CancelRun
    Cancelling --> Idle: 中止确认
    Running --> Idle: Turn 完成 (更新 Live Activity / 发完成通知)
    Running --> Error: 运行时/模型异常
    Error --> Idle: 用户重试或恢复
```

- **单调递增序号（`sequence`）**：每条事件（思考增量、文本增量、工具状态变更、审批请求、产物更新、Diff 摘要）落盘宿主机 SQLite WAL 时分配全局单调递增的 `uint64` 序号。
- **断线无损续传**：iOS 端在本地 GRDB 中记录每个会话已确认落盘的 `last_seen_seq`。无论经历 App 杀进程、Wi-Fi 切 5G 还是多路径切换，重新调用 `SubscribeEvents(conversation_id, after_sequence)` 后，宿主机精确补发差量事件，再无缝衔接实时流。
- **输入幂等性（Idempotent Outbox）**：手机端发送消息或审批指令时均生成 UUIDv7 作为 `client_msg_id` 并持久化到本地 Outbox。若发送瞬间断网触发重传，宿主机根据 `client_msg_id` 去重表保证不会重复执行同一条 Prompt 或重复批准命令。

#### 2.2 高频流控与背压保护
- **Token 聚合微批（Server-side Micro-batching）**：宿主机对极高频的小 Token 碎片按 **20ms 时间窗或 256 字节阈值**进行合并装帧，显著降低移动网络射频唤醒次数与电量消耗，同时人类视觉完全无感（50fps 刷新率）。
- **大附件分块传输**：图片、日志文件与大体积 Artifact 采用独立分块流与 SHA-256 校验，绝不阻塞主对话事件流通道。

---

### 模块 3：三轨自适应多路径网络与零信任配对引擎

#### 3.1 零信任配对流程（一次扫码，多轨通用）
1. 宿主机首次初始化生成长期 **Ed25519 设备身份密钥** 与自签 TLS 证书（提取其 **SPKI SHA-256 公钥指纹**）。
2. 用户在 macOS 菜单栏或终端执行配对，生成**有效期 3 分钟、单次有效**的配对二维码，包含：`host_id`、`spki_sha256`、一次性 `pairing_secret`、可选 `ts_hostname` 及可选 `relay_channel_id`。
3. iOS 扫码后，在手机本地 **Secure Enclave / Keychain** 生成设备专属密钥对，通过任意可达通道（优先局域网 Bonjour）发送握手交换公钥；宿主机校验 `pairing_secret` 后将 iOS 公钥写入本地信任白名单并立即作废该一次性凭证。
4. 配对完成后，iOS 端同时拥有访问该宿主机的全部三轨安全凭据，且宿主机支持随时**单设备一键吊销**。

#### 3.2 三轨传输策略与自动竞速（Smart Multipath Transport）

| 优先级 | 传输轨道 | 技术实现机制 | 自动触发与回退策略 |
| :---: | :--- | :--- | :--- |
| **P1（默认首选）** | **同局域网 Wi-Fi / AWDL** | `NWBrowser` 发现 `_agy-remote._tcp`；`NWConnection` 开启 `includePeerToPeer = true`，启用 TLS 1.3 + `sec_protocol_options_set_verify_block` 校验 SPKI 公钥指纹；底层优先 QUIC (HTTP/3) 回退 HTTP/2 | 局域网接口可用时 0ms 立即发起；若 150ms 未完成握手，并行启动 P2 竞速 |
| **P2（跨网主力）** | **Tailscale 直连（嵌入式优先）** | 先探测系统路由是否已存在活跃 Tailscale（`100.64.0.0/10`）：若有则直接复用系统栈连接 `ts_hostname`；若无则拉起进程内用户态 **`TailscaleKit` (`libtailscale`/`tsnet`)**，通过进程内回环 SOCKS5 代理或用户态 Dial 喂给 `connect-swift` | 自动穿透对称 NAT（WireGuard P2P 优先，失败自动走 DERP）；**绝不占用 iOS 系统 VPN 槽位**；若 800ms 未就绪或用户未启用 Tailscale，并行启动 P3 |
| **P3（全网兜底 + 推送）** | **E2EE 无状态 Relay** | 宿主机保持单一轻量化 HTTPS/WebSocket 出站长连接至自托管/官方 Relay；所有负载先在应用层以双方 `X25519` 协商密钥 + `ChaCha20-Poly1305` 加密再封装传输 | 突破仅放行 443 端口的严苛企业防火墙；同时作为 **APNs 离线唤醒与锁屏审批通道** |

#### 3.3 链路切换防抖与无缝迁移
- iOS 端由 `NWPathMonitor` 持续监听网络接口变化（Wi-Fi ↔ 蜂窝 5G ↔ 无网）。
- **先建后断（Make-Before-Break）**：当检测到更优链路恢复（例如走回家连上 Wi-Fi），先在后台与 LAN 轨道建立好新流并对齐 `sequence`，确认首个心跳成功后平滑切流并关闭旧的 Tailscale/Relay 流，彻底避免切换瞬间的断线提示。

---

### 模块 4：iOS 客户端核心架构与离线优先数据层

#### 4.1 并发与状态架构（Swift 6 Strict Concurrency）
采用 **四层单向清晰边界**，严禁视图直接操作网络或数据库：
1. **Transport & Protocol Layer（Actor）**：管理多路径连接、`connect-swift` 流生命周期、自动重连与心跳探测。
2. **Event Ingestion & Coalescer Layer（Background Actor）**：
   - 接收原始 `AgentEventEnvelope`，立即批量事务写入本地 GRDB SQLite（保证断电/闪退不丢数据）。
   - 对高频文本/思考增量做 **16ms–32ms 节流聚合（Coalescing）**，合并为单一 UI Diff 批次再投递给主线程，确保 120Hz 滚动下主线程 CPU 占用低于 25%。
3. **Domain Store Layer（`@MainActor @Observable`）**：
   - 按细粒度对象拆分状态（`HostStore`、`ConversationListStore`、`ActiveSessionStore`、`ActiveTailBlockStore`、`AuxPaneStore`）。
   - **关键性能纪律**：流式追加只修改末尾单一 `ActiveTailBlockStore` 的文本属性，绝不触发整个 `messages` 数组的全局重新 Diff！
4. **Presentation Layer（SwiftUI + 局部 UIKit 桥接）**：
   - 声明式 SwiftUI 构建全部导航、卡片、审批条与 Liquid Glass 视觉体系；仅对超高频/大文档子组件（`Runestone` 代码视图、`SwiftTerm` 终端、沙箱 `WKWebView`）通过 `UIViewRepresentable` 精准桥接。

#### 4.2 离线优先存储设计（GRDB SQLite WAL）
- **WAL 并发模式**：允许后台写入事件流的同时，主线程无锁读取历史会话列表与搜索结果。
- **核心表模型**：`hosts`（配对宿主机与证书指纹）、`projects`、`conversations`（含 `last_seen_seq` 与本地阅读进度）、`events`（结构化事件日志）、`outbox_commands`（待发送离线指令队列）、`fts_search`（FTS5 虚拟表，支持秒级离线检索历史对话与代码片段）。
- **冷启动体验**：打开 App 200ms 内直接从本地 SQLite 完整渲染上次退出时的对话画布与滚动位置，网络建连与增量同步在后台静默完成。

---

### 模块 5：120Hz 流式渲染与交互引擎

#### 5.1 两段式块级冻结 Markdown 渲染策略
- **结构拆分**：单条 Assistant 消息在模型层被拆分为有序块列表：`[ThinkingBlock, MarkdownBlock*, ToolCallGroupBlock*, ArtifactCardBlock*]`。
- **冻结机制**：
  - 使用 `Microsoft/SwiftStreamingMarkdown`（或 `swift-markdown` AST 引擎）实时解析末尾正在生长的文本块。
  - 一旦遇到完整块边界（双换行段落结束、围栏代码块闭合、表格结束），立即将该块标记为 **Immutable Frozen Block** 并缓存其排版属性；后续新 Token 只更新末尾的唯一 `ActiveBlock`，彻底根治传统聊天 App 流式输出时整屏跳动与卡顿。
- **智能滚动锚定（Smart Auto-Scroll）**：仅当用户当前处于底部阈值（如距底 < 40pt）时自动平滑跟随新输出；一旦检测到用户向上回翻阅读历史，立即解除自动滚动并浮现轻量“回到底部”胶囊按钮，绝不与用户抢手势。

#### 5.2 工具调用折叠与审批风控交互
- **Tool Timeline 降噪**：连续执行的只读工具（如连续 5 次 `read_file` / `grep_search`）自动聚合为一条可展开摘要胶囊（例如：`已检索 5 个文件 · 1.2s`），把宝贵的手机屏幕空间留给真正重要的推理结论与修改变更。
- **Sticky Approval 闭环**：
  - 审批请求到达时触发轻重分明的触觉反馈（`UINotificationFeedbackGenerator`）。
  - 展示工具名称、目标路径/完整 Shell 命令（语法高亮）、风险等级徽标与 3 个明确动作按钮（`批准一次` / `本项目始终允许` / `拒绝并附理由`）。
  - 命中 `require_biometric = true` 时，点击“批准”先唤起 `LAContext` Face ID / Touch ID 验证，通过后再签发带生物识别确认标记的 `SubmitApproval` 请求。

#### 5.3 沙箱 `WKWebView` 池（仅用于不可原生替代的富媒体）
- 仅用于渲染 **Mermaid 流程图/时序图、HTML Auxiliary Pane 与 Generative UI 交互组件**。
- 预热 1–2 个隐藏实例复用进程内存，启用严格 CSP（默认禁止非授权外网请求），注入宿主机同步的深浅色 CSS 变量，并通过 `WKScriptMessageHandler` 动态回传渲染高度，消除内部双滚动条。

---

### 模块 6：辅助工作台引擎（Auxiliary Pane 全家桶）

1. **Git Diff 审阅引擎（`SwiftTreeSitter` + `Runestone` / `CodeEditSourceEditor`）**：
   - 文件列表按目录分组，显示 `+新增 / -删除` 统计与文件状态徽标（`M` / `A` / `D` / `R`）。
   - 支持按 Hunk 快速跳转（上一处变更 / 下一处变更），折叠未变更的上下文行（点击展开 ±20 行）。
   - **移动端特色闭环**：长按或点击任意代码行范围，弹出“向 Agent 评论此代码”，自动关闭 Sheet 并在输入框插入 `@relative/path.swift:L42-L58` 引用标签，实现极速手机端 Code Review。
2. **原生交互式终端（`SwiftTerm`）**：
   - 支持查看 Agent 正在运行的后台命令实时日志流（只读防误触模式，可一键切换交互接管），也支持随时新建宿主机 Shell 终端执行手动排障（如 `git log`、`docker ps`）。
   - 底部悬浮双排可滑动 **Terminal Accessory Bar**，支持 `Ctrl` 单次粘滞按下（按一次 `Ctrl` 再按 `C` 发送 `^C`）、方向键、历史命令快捷输入。
3. **Artifacts 与 Subagent / Swarm 视图**：
   - **Artifacts**：支持直接阅读计划书、演进报告、生成图片；对于需要决策确认的 Artifact（如实施计划），底部提供与 PC 端一致的 `Proceed（批准执行）` 与 `添加修订意见` 按钮。
   - **Subagents / Swarm**：以紧凑树状时间线展示主 Agent 与各并发子代理/后台任务的实时状态（`Running` / `Waiting` / `Done` / `Failed`）、当前焦点文案及独立日志查看入口。
4. **`@` Mentions 与 `/` Slash Commands 检索引擎**：
   - 宿主机维护内存级文件索引（遵循 `.gitignore` 过滤）并缓存给 iOS 端做毫秒级本地模糊匹配（Fuzzy Match）；支持 `@文件`、`@目录`、`@历史会话`、`@终端输出`、`@MCP/Rules` 分类切换。

---

### 模块 7：iOS 系统级生态闭环

#### 7.1 Live Activities 与灵动岛（ActivityKit）
- **生命周期管理**：
  - 当任意监控中的会话进入 `RUN_STATE_RUNNING` 且用户切出 App，本地或通过 ActivityKit Push Token 自动启动 Live Activity。
  - **Compact 形态**：左侧显示项目首字母/状态脉冲点，右侧显示当前阶段图标（思考中 / 执行工具 / 需审批琥珀色感叹号）。
  - **Expanded / 锁屏卡片形态**：展示项目名、当前步骤摘要（如 `Running swift test · 3/5`）、耗时计时器，以及直达会话或直接批准的深度链接（Deep Link）。
  - 会话回归 `Idle` 超过 2 分钟或完成后自动展示完成摘要并在 5 分钟后优雅退场，不常驻骚扰用户。

#### 7.2 端到端加密 APNs 推送与锁屏交互审批
```mermaid
sequenceDiagram
    participant Bridge as PC Agy-Go Bridge
    participant Relay as E2EE Push Gateway
    participant APNs as Apple APNs
    participant NSE as iOS NotificationServiceExt
    participant User as 锁屏界面

    Bridge->>Bridge: 检测到 Tool 审批且 iOS 离线
    Bridge->>Bridge: 用 iOS 公钥加密 {cmd, risk, approval_id}
    Bridge->>Relay: POST /push (仅传密文 ciphertext + device_token)
    Relay->>APNs: 下发 mutable-content=1 加密通知
    APNs->>NSE: 唤醒扩展进程 (30s 窗口)
    NSE->>NSE: 从 App Group Keychain 读取私钥本地解密
    NSE->>User: 展示明文命令预览 + [批准] [拒绝] 交互按钮
    User->>NSE: 锁屏点击 [批准] (低/中风险允许直接确认)
    NSE->>Bridge: 后台回调 SubmitApproval (经最短可达通道)
```
- **安全约束**：高风险（`HIGH`）操作推送绝不提供锁屏直接批准按钮，强制要求点击通知解锁手机并通过 Face ID 审阅完整命令后方可放行。

#### 7.3 App Intents、Action Button 与语音编程
- 注册 `StartAgentTaskIntent`、`CheckAgentStatusIntent` 等标准 `AppIntent`，天然接入 Siri、Shortcuts 快捷指令和 iPhone 侧边 Action Button。
- 语音输入支持双引擎切换：默认使用系统 `SpeechAnalyzer`（零包体增量、省电）；专业设置中可下载端侧 `WhisperKit` 模型，提升中英混排代码专有名词（框架名、驼峰变量、Shell 命令）识别准确率。

---

### 模块 8：性能 SLA、安全基线与验收测试策略

#### 8.1 核心量化性能指标（SLA）

| 指标项 | 目标基准 | 验证方法 |
| :--- | :--- | :--- |
| **App 冷启动到首屏可交互** | **< 250 ms**（加载上次本地缓存会话） | Instruments App Launch 模板实测 |
| **局域网首字节响应延迟（LAN RTT）** | **< 10 ms**（同 Wi-Fi 5GHz/6GHz） | Bridge ↔ iOS Ping 压测统计 P95 |
| **高频流式渲染帧率** | **稳定 ≥ 115 fps**（ProMotion 120Hz 机型，100 tokens/s） | Instruments Core Animation / SwiftUI View Body 次数审计 |
| **Wi-Fi ↔ 5G 切换恢复耗时** | **< 1.5 s** 且 **0 丢字 / 0 重复事件** | 弱网与接口切换自动化注入测试 |
| **iOS 前台常态内存占用** | **< 120 MB**（含 1 个活跃终端 + 500 条消息会话） | Instruments Allocations / Leaks Memgraph 检查 |
| **宿主机 Bridge 空闲资源占用** | **CPU < 0.5%，内存 < 35 MB** | macOS Activity Monitor 24 小时驻留观测 |

#### 8.2 安全与合规检查清单
- **密钥隔离**：宿主机配对密钥与设备白名单落盘权限严格为 `0600`；iOS 私钥存于 Keychain（App Group 仅共享通知解密所需最小凭据）。
- **无敏感日志泄露**：Bridge 与 iOS 日志系统默认对 Prompt 正文、代码内容、认证头、配对码执行脱敏，生产包严禁打印明文业务载荷。
- **App Store 合规**：零私有 API 调用、零动态代码下发、完整声明 `NSLocalNetworkUsageDescription` 与 Bonjour 服务清单、`TailscaleKit` 使用纯用户态且遵循 OAuth 标准流程。

#### 8.3 分层验证矩阵
1. **协议契约测试（Contract Tests）**：使用 `buf breaking` 防破坏性变更；Go Bridge 与 Swift `AgyProtocol` 通过共享 Golden Event Fixtures 验证序列化/反序列化与断线续传游标一致性。
2. **核心 E2E 回归场景（重点聚焦高风险工作流）**：
   - 场景 A：扫码配对 → 局域网新建会话 → 流式接收思考/文本/工具调用 → 审批放行 → 查看 Git Diff。
   - 场景 B：流式输出中途强制切断 Wi-Fi 切入 Tailscale/Relay → 验证事件序号零缺失、零重复。
   - 场景 C：PC 端 Antigravity 2.0 发起会话 → 验证 iOS 端实时镜像同步 → iOS 端中途接管并发送追问。
   - 场景 D：App 彻底杀进程 → 宿主机触发高/低危审批 → 验证加密 APNs 本地解密展示、低危锁屏直批、高危强拉 Face ID。
3. **真机硬件验证**：所有手势、软键盘避让、触感反馈、Bonjour/AWDL、Tailscale 并发 VPN 共存与灵动岛，**必须以真机测试结果作为发布验收依据**（模拟器仅用于 UI 布局和单测）。

---

## 6. 里程碑排期与交付定义（Roadmap & DoD）

| 阶段 | 周期 | 核心目标 | 必须达成的完成定义（Definition of Done） |
| :--- | :---: | :--- | :--- |
| **Phase 0：协议基线与 Bridge MVP** | 第 1–2 周 | 打通宿主机数据平面与局域网加密通道 | 完成 `proto/agy/remote/v1` 冻结与 `buf` 双端生成；`agy-bridge` 跑通 `ConversationService` + `ACP` + SQLite Event Store + Bonjour/TLS 二维码配对 |
| **Phase 1：iOS 局域网日用 MVP** | 第 3–5 周 | 跑通端到端核心对话与审批体验 | iOS 真机扫码 3 秒配对；实现 120Hz 流式 Markdown/Thinking/Tool Cards + Sticky Approval + GRDB 冷启动秒开与离线草稿 |
| **Phase 2：PC 2.0 完整工作台对齐** | 第 6–8 周 | 补齐 Auxiliary Pane 全家桶与桌面实时镜像 | 上线 Git Diff Hunk 审阅与行引用、`SwiftTerm` 终端、Artifacts/Mermaid 预览、`@`/`/` 检索、Subagents 监控、桌面端会话实时镜像与 macOS Menu Bar App |
| **Phase 3：跨网随行与系统级生态闭环** | 第 9–11 周 | 离开局域网无感随行 + iOS 杀手级体验 | 合入 `TailscaleKit` + Smart Multipath 切网引擎（零丢字）；上线自托管 E2EE Relay + APNs 密文锁屏审批 + Live Activities 灵动岛 + Face ID 风控 + 语音/Action Button |
| **Phase 4：专业打磨与公测发布** | 第 12 周+ | 多机集群、iPad 专业分屏、TestFlight 发布 | 完成 iPad 三栏工作台与键盘快捷键、多宿主机切换、24 小时稳定性压测、App Store 合规预审与 TestFlight 灰度上线 |

---

## 7. 关键风险与缓解预案

| 风险项 | 发生概率 | 应对预案 |
| :--- | :---: | :--- |
| **Antigravity 内部本地格式或 CLI 行为变动** | 中 | 所有 Antigravity 特有逻辑严格封装在 `bridge-go/internal/adapter/antigravity/` 与 `transcript/` 中；支持宿主机独立热更新升级，不阻断 iOS 发版 |
| **`TailscaleKit` (Go XCFramework) 引入包体积增长或 iOS 内存波动** | 中 | 采用按需懒启动策略（仅当 LAN 不可达且系统无活跃 Tailscale 时初始化 `tsnet`），App 退后台立即优雅休眠释放内存；同时保留“零内置 Tailscale 轻量构建变体”选项 |
| **iOS 18+ 局域网权限被用户误点拒绝** | 高 | 在扫码配对前提供清晰的场景化前置引导页解释权限用途；检测到 `.policyDenied` 时提供一键跳转系统设置页并自动回退至 Tailscale/Relay 通道 |
| **高危命令误审批导致宿主机数据损失** | 低但致命 | 宿主机静态风险分级 + iOS Face ID 强认证 + 强制展示完整未截断命令预览 + 默认继承宿主机 Antigravity Terminal Sandbox 保护 |
