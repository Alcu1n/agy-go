# 原生 Antigravity iOS Remote App：最优技术框架与深度架构路径调研报告

> **文档定位**：本报告面向工程立项与架构决策，基于对 Google Antigravity 官方技术体系（Antigravity App 2.0、`agy` CLI、ConnectRPC `ConversationService`、ACP 开放协议、Python SDK、原生 Remote Control）、社区开源生态（`porta`、`happy`、`vibetunnel`、`omnara` 等）及 Apple iOS 原生技术栈的深度调研，提出一套**可落地、合规、低延迟、接近 PC 端 100% 能力且具备 iOS 顶级原生手感**的完整技术方案。

---

## 1. 执行摘要与核心结论（Executive Summary）

### 1.1 一句话最优架构结论

制作一款体验媲美甚至在移动场景超越 PC 端的原生 Antigravity iOS Remote App，最优解**不是** WebView 套壳，**不是** VNC/CDP 屏幕像素流，也**不是**把 iOS 端直接硬编码绑定在某个内部私有接口上，而是采用：

> **「PC 端轻量化多模桥接守护进程（Go Bridge Daemon） + 三轨自适应零配置加密网络（LAN Bonjour → 嵌入式 Tailscale `libtailscale` → E2EE Relay & APNs 推送网关） + Swift 6 / SwiftUI 全原生客户端（120Hz 流式渲染 + 原生 Diff/终端 + 灵动岛/交互通知）」**

### 1.2 核心架构总览

```mermaid
flowchart TB
    subgraph iOS["iOS 原生客户端（Swift 6 + SwiftUI + Liquid Glass）"]
        UI["原生交互层<br/>Chat Canvas / Tool Cards / Sticky Approval / @ & / Picker"]
        AUX["辅助面板（Auxiliary Sheet）<br/>Diff Review / SwiftTerm PTY / Artifacts / Swarm Tree"]
        SYS["iOS 系统深度集成<br/>Live Activities 灵动岛 / APNs 锁屏审批 / App Intents / 语音"]
        STORE["离线优先状态层<br/>@Observable + GRDB SQLite Event Store"]
        NET["Smart Multipath Transport（多路径无缝切换引擎）<br/>connect-swift + Session Cursor 断线续传"]
        UI --> STORE
        AUX --> STORE
        SYS --> STORE
        STORE --> NET
    end

    subgraph Transport["三轨自适应传输层（零信任端到端加密）"]
        T1["轨道 1：同局域网 Wi-Fi / AWDL<br/>Bonjour NWBrowser + TLS 1.3 公钥 Pinning + QUIC/H2"]
        T2["轨道 2：Tailscale 跨网 P2P<br/>嵌入式 TailscaleKit(libtailscale/tsnet) 或系统 Tailscale"]
        T3["轨道 3：E2EE 轻量中继 & APNs 网关<br/>X25519+ChaCha20-Poly1305 密文透传 + 离线唤醒推送"]
    end

    subgraph Host["PC / Mac 宿主机（Agy-Go Bridge Daemon，Go 单文件进程）"]
        GW["统一移动端网关（connect-go / HTTP2 / WebSocket）<br/>Event Log 持久化 + 多端游标同步 + 鉴权"]
        subgraph Adapters["Antigravity 双模协议适配器"]
            A1["标准主路径：ACP (JSON-RPC) + agy CLI + ConversationService"]
            A2["本地工作区引擎：Git Diff / File Watcher / PTY (creack/pty)"]
            A3["增强同步器（可选只读）：Transcript & Artifacts 实时镜像"]
        end
        AGY["本地 Antigravity 运行时<br/>Language Server / MCP / Skills / Sandbox / 本地代码库"]
        GW --> Adapters
        Adapters --> AGY
    end

    NET <--> T1 <--> GW
    NET <--> T2 <--> GW
    NET <--> T3 <--> GW
```

### 1.3 最终推荐技术栈一览

| 层级 | 推荐选型 | 核心理由 |
| :--- | :--- | :--- |
| **PC Host Bridge** | **Go 1.24+**（`connect-go` + `creack/pty` + `fsnotify` + `tsnet`） | 单二进制零依赖分发（macOS Menu Bar / LaunchAgent + Linux/Windows），天然与 Tailscale `tsnet` 同源，并发协程处理多路 PTY/流式 RPC 极轻量 |
| **Antigravity 接入层** | **ACP (`Agent Client Protocol`) + `ConversationService` (ConnectRPC) + 本地 Workspace 引擎** | 兼顾官方开放标准稳定性、多 Agent 扩展性与 PC 端全量功能（Diff、终端、Artifacts、会话管理），且保证 **Zero Token Handling**（Google 凭据永不离开 PC） |
| **RPC 与流式协议** | **ConnectRPC（Protobuf over HTTP/2 / WebSocket）** | 与 Antigravity 语言服务器同协议体系；Swift 端用 Buf 官方 `connect-swift`（<200KB），支持强类型双向流与一键代码生成 |
| **局域网网络** | **Apple `Network.framework`（Bonjour `NWBrowser` + TLS 1.3 SPKI Pinning + QR 配对）** | 局域网 <5ms 延迟，DHCP 换 IP 自动重连，支持 `includePeerToPeer` 点对点 Wi-Fi，扫码一次完成零信任证书绑定 |
| **跨网远程网络** | **嵌入式 `tailscale/libtailscale`（`TailscaleKit`）为主 + 系统 Tailscale 协同 + E2EE Relay 兜底** | **突破性优势**：`TailscaleKit` 在用户态运行 `tsnet`，**不占用 iOS 唯一的系统 VPN 槽位**；叠加轻量 E2EE Relay 解决 iOS 杀后台后的 APNs 实时推送 |
| **iOS 客户端框架** | **Swift 6 + SwiftUI（iOS 18+，适配 iOS 26/27 Liquid Glass）+ `@Observable` + SPM 模块化** | 极致 120Hz 原生流畅度、低功耗、无缝接入 Apple 原生视觉与系统扩展（Widget/Live Activity/Siri/Haptics） |
| **流式 Markdown 渲染** | **`Microsoft/SwiftStreamingMarkdown`**（或自研基于 `swift-markdown` AST 的块级冻结引擎） | 专为 LLM Token 流式输出优化，原生支持 LaTeX 数学、表格、内联引用，消除流式重排抖动 |
| **代码 Diff 与高亮** | **`SwiftTreeSitter` + `Runestone`（或 `CodeEditSourceEditor`）+ `HighlightSwift`** | 增量 AST 高亮，超大 Diff 文件 120Hz 滚动不卡顿，支持 Hunk 级审阅与行内差异标注 |
| **交互式终端** | **`SwiftTerm`**（Miguel de Icaza 维护） | 工业级 VT100/xterm-256color 原生终端控件，直连 Host PTY 流，配移动端快捷键条 |
| **本地缓存与离线** | **`GRDB.swift`（SQLite WAL 模式）** | 持久化 Append-only Event Log 与会话快照，冷启动 <200ms 秒开，断网可阅读历史与编辑草稿 |

---

## 2. PC 端完整能力拆解与移动端原生体验映射

要实现“**基本完整的 PC 端同等使用体验 + 原生手机端体验**”，必须先对标 **Antigravity App (2.0)** 与 **`agy` CLI** 的全部核心功能面，再重新用移动端原生交互范式解构，而不是把桌面三栏强行缩进 6.1 英寸屏幕。

### 2.1 PC 端能力清单 vs iOS 原生映射矩阵

| PC 端能力模块 | Antigravity 桌面端具体功能 | iOS 原生端映射方案（iPhone / iPad） | 移动端体验增强点 |
| :--- | :--- | :--- | :--- |
| **左侧边栏（Navigation）** | Projects / Workspaces 切换、会话列表（置顶/星标/归档/分组/搜索）、Scheduled Tasks (Cron/Timer)、Plugins/Skills/Rules/MCP 状态 | iPhone：`NavigationStack` + 左滑/左上角抽屉切换 Project 与会话；iPad：`NavigationSplitView` 三栏布局 | 下拉快速筛选 `Running` / `Needs Approval` 会话；Spotlight 全局检索历史会话 |
| **主对话画布（Chat Canvas）** | 流式回复、可折叠 Thinking/Thoughts 思考链、Markdown/LaTeX/表格/代码块、Tool Call 执行卡片、模型与 Thinking Level 切换（Neon/Carbon/Hydrogen/Orchestrator） | 120Hz `ScrollView` + 块级冻结渲染；Thinking 链实时滚动单行摘要（点击展开）；工具调用自动折叠为紧凑 Timeline | 触觉反馈（Haptics）：Agent 完成思考、工具失败、请求审批时分别给出差异化震动 |
| **上下文输入（Composer）** | `/` Slash Commands 菜单、`@` Mentions（文件/文件夹/历史会话/终端/规则/MCP）、图片与文件拖拽上传 | 悬浮 Liquid Glass 输入胶囊；输入 `/` 或 `@` 弹出原生底部模糊搜索 Sheet；支持相机拍照、相册截图涂鸦、iOS Share Sheet 跨 App 分享文件给 Agent | **端侧语音编程**：按住语音键使用 Apple `SpeechAnalyzer` / `WhisperKit`，识别中英混杂变量名并自动转文本 |
| **权限与审批（Human-in-the-Loop）** | Tool Execution Policy（`always-proceed`/`request-review`/`strict`/`proceed-in-sandbox`）、运行命令/修改文件/访问外网前的交互审批、多选题 `ask_question` | 输入框上方自动升起 **Sticky Approval Card**（显示完整命令/风险等级/受影响文件，一键 `Approve` / `Always Allow` / `Deny`） | **锁屏交互审批**：APNs 推送直接附带操作按钮；高危命令（删除/生产发布）可强制 **Face ID** 二次验证 |
| **辅助面板（Auxiliary Pane）** | Subagents & Swarm 树、Background Tasks 日志、Artifacts 审阅与批注、Files Changed（Git Diff）、交互式 Terminals | 顶部状态条 / 右滑边缘唤起 **Segmented Auxiliary Sheet**（4 个原生 Tab：`Diff` / `Terminal` / `Artifacts` / `Agents`） | Diff 支持 Hunk 级滑动审阅与行级评论回传给 Agent；Terminal 配自定义触控工具栏（`Esc`/`Ctrl`/`Tab`/方向键） |
| **配置与用量（Settings）** | 全局/项目级沙箱与权限策略、Allowlist/Denylist、Models & Usage 配额查询、Keep Awake | 原生 SwiftUI Grouped Form；实时监控宿主机电量、CPU、网络通道（LAN/Tailscale）与唤醒状态（防止 Mac 合盖断连） | 支持在手机上远程一键触发宿主机 `caffeinate`（保持唤醒）或优雅中止失控的 Agent 循环 |

### 2.2 超越 PC 的 iOS 原生杀手级场景

1. **Live Activities 与灵动岛（ActivityKit）**：当你离开工位去倒咖啡或通勤时，灵动岛常驻显示当前活跃 Agent 进度（例如：`Refactor Auth · Running pytest (4/6)`）；一旦遇到 `WAITING_USER_ANSWER`（需要确认命令），灵动岛立即转为琥珀色高亮并震动，轻点直达审批卡片。
2. **后台静默与交互式推送（APNs + `UNNotificationAction`）**：App 彻底关闭时，Agent 完成长任务或卡在权限确认节点，立即推送富文本通知（附带命令预览或 Diff 统计 `+42 -15`），长按通知即可在锁屏直接点 **“批准执行”**，无需解锁打开 App。
3. **Action Button / Siri / App Intents**：走在路上想到一个 Bug，按下 iPhone 侧边 Action Button 直接口述需求，App Intent 自动将语音转录并投递到指定 Mac 项目的默认分支开启后台 Agent 会话。

---

## 3. 核心痛点剖析：Antigravity 协议接入与开源生态深度调研

制作第三方原生 iOS 客户端的最大工程挑战，在于**如何以高保真、低延迟、高稳定且合规的方式对接本地 Antigravity 运行时**。我们对现有官方体系和社区开源项目进行了全面拆解。

### 3.1 社区开源与标杆项目全景调研

| 项目 / 仓库 | 定位与协议 | 核心机制 | 可借鉴之处 | 局限性 |
| :--- | :--- | :--- | :--- | :--- |
| **Antigravity Official Remote Control** (`antigravity.google`) | 官方 Web/PWA 远程控制 | 本地桌面/CLI 发起出站加密反向隧道，同步至 `antigravity.google` 账号云端，支持 Web Push | 零配置跨网体验、官方原生状态全量对齐 | 封闭协议，面向官方 Web/PWA，第三方原生 App 无法直接调用私有中继；企业 GCP 账号受限 |
| **`L1M80/porta`** | Antigravity 开源轻量远程 PWA | 本地代理桥直连 Antigravity **Language Server (ConnectRPC / Protobuf)**，经 WebSocket 推给前端 | **Zero Token Handling**（凭据不离机）；传输结构化 RPC 而非像素，极省流量 | 依赖部分未公开的内部 LS Protobuf Schema，随 Antigravity 版本迭代存在破坏性变更风险 |
| **`krishnakanthb13/antigravity_phone_chat`** / **`EvanDbg/antigravity-remote-dev`** | 社区手机远程控制脚本 | 通过 **Chrome DevTools Protocol (CDP)** 扫描 Electron 调试端口，抓取 DOM 快照并注入点击/输入 | 无需理解后端协议，开发极快 | **脆弱且非原生**：DOM 改版即失效，无法渲染原生 Diff/终端/灵动岛，延迟和稳定性差 |
| **`agentclientprotocol/agent-client-protocol` (ACP)** + `antigravity-acp` | Zed/JetBrains/Google 推动的开放 Agent 协议 | 基于 **JSON-RPC 2.0** 的标准化客户端-Agent 协议（`initialize`, `session/new`, `session/prompt`, `session/update`, 权限审批门控） | **完全开放、合规、标准化**，且一套客户端可同时驱动 Antigravity (`agy`)、Claude Code、Codex 等多 Agent | 纯 ACP 聚焦对话与审批循环，不含“历史项目管理、完整 PTY 终端、Artifacts 浏览器”等外围桌面特性，需 Bridge 补全 |
| **`google-antigravity/antigravity-sdk-python`** | 官方开源 Python SDK | 封装官方编译运行时二进制，提供异步 Token 流、`response.thoughts`、`response.tool_calls`、安全策略钩子 | 官方公开支持，强类型事件流清晰 | 主要面向独立脚本/流水线，需要自己构建会话复用与桌面共享状态 |
| **`slopus/happy` (`happier-dev/happier`)** | 知名开源 AI Coding 手机端（标杆） | 本地 CLI Wrapper + **零知识端到端加密（E2EE）Relay** + 原生移动端（审批、语音、推送） | **E2EE 中继设计**与扫码配对极佳，Relay 无法窥探代码且天然支持 APNs 推送 | 偏向终端 CLI 包装，富文本 Artifact / 复杂桌面工程能力较弱 |
| **`amantus-ai/vibetunnel`** | 终端到移动端的极简 PTY 代理 | 轻量级本地二进制 `vt` 捕获原生 PTY + Git Worktree Hook 同步 + 推荐搭配 Tailscale | **PTY 捕获与 Git Worktree 追踪**设计非常干净 | 本质是终端镜像，缺少结构化的 Agent 思考链、工具审批卡片和原生富文本体验 |
| **`omnara-ai/omnara`** | 开源 Agent 控制面平台 | 将所有输出、输入和工具调用记录为 **Append-only Typed Event Rows**，SSE 推送状态 | **事件溯源（Event Sourcing）思想**是移动端断网重连、跨端状态同步的银弹 | 偏重云端控制面与 Postgres，本地单机场景偏重 |

### 3.2 四条接入路径深度评估

| 评估维度 | 路线 A：包装官方 Remote Control Web | 路线 B：直连本地 LS 内部 ConnectRPC (`porta` 模式) | 路线 C：开放协议 ACP + `ConversationService` + 本地 Workspace 引擎 | 路线 D：CDP DOM 抓取 |
| :--- | :--- | :--- | :--- | :--- |
| **原生 iOS 体验上限** | 低（本质 WKWebView 套壳） | 极高（全量结构化数据） | **极高**（全量结构化数据 + 完整原生 UI） | 极低（易错位卡顿） |
| **与 PC 端 2.0 会话实时互通** | 完美 | 完美 | **高**（通过 `ConversationService` + 只读 Transcript 监听实现实时同步） | 仅镜像当前窗口 |
| **协议稳定性 / 抗升级能力** | 中 | 低-中（内部未公开 Proto 变动风险） | **极高**（官方公开 ConnectRPC + 开放标准 ACP + 文件系统标准格式） | 极低 |
| **合规与账号安全** | 需处理 Google OAuth/Cookie，有风控风险 | 内部未公开 RPC 处于条款灰区 | **最高**（完全基于公开接口与本地开发工具链，Zero Token Handling） | 需开启调试端口，安全面差 |
| **多 Agent 未来扩展性** | 仅 Antigravity | 仅 Antigravity | **极强**（同一套 iOS App 天然兼容 `agy`/Claude/Codex） | 极差 |

### 3.3 开创性架构决策：Agy-Go Bridge 的「双模混合适配架构」

综合稳定性、合规性与 100% PC 体验还原，**最优解是路线 C 为主干，融合路线 B 的公开接口与只读数据平面**：

1. **控制面（Control Plane）—— 官方公开 API + 开放协议**：
   - **会话元数据管理**：直接调用 Antigravity 语言服务器官方公开的 **`product.v1.ConversationService`**（Connect HTTP+JSON，`CreateConversation` / `ListConversations` / `GetConversation` / `UpdateConversation` / `DeleteConversation`），获取与 PC 端完全一致的会话列表、分组、星标、置顶、归档和运行态（`RUN_STATE_IDLE` / `RUNNING` / `CANCELLING`）。
   - **对话执行与审批循环**：通过标准 **ACP (`Agent Client Protocol`)** 驱动 `agy` 运行时（或 SDK Harness），原生获得 `agent_message_chunk`、`thoughts`、`tool_call`、`permission_request` 的结构化流，完全合规且免受内部私有 Protobuf 变更破坏。
2. **数据面（Data Plane）—— 本地 Workspace 增强引擎**：
   - **Git & Diff 引擎**：Bridge 在宿主机直接调用 `git status` / `git diff --unified=3` / worktree 检查（配合 `fsnotify` 监听变更），秒级生成结构化 Hunk Diff 给 iOS 原生代码审阅器。
   - **原生 PTY 终端引擎**：通过 Go `creack/pty` 在宿主机创建并复用真正的伪终端（支持 `tmux` / shell 附着），双向透传字节流给 iOS 端的 `SwiftTerm`。
   - **Artifacts & Transcript 只读镜像器（关键创新！）**：Antigravity 将对话记录（`transcript.jsonl`）和产出物（Artifacts Markdown/图片/图表）持久化在本地目录（`<appDataDir>/brain/<conversation-id>`）。Bridge 通过 `fsnotify` 实时 tail 变更并推送增量事件，**实现“在 Mac 桌面端 Antigravity 2.0 发起的会话，手机端无需任何私有 Hack 即可实时观看进展、审阅 Artifact 并随时接管”**！
3. **事件溯源总线（Append-only Event Log）**：
   - 借鉴 `Omnara` 的设计，Bridge 为每个会话维护单调递增的 `event_seq`（存储在宿主机本地 SQLite WAL 中）。iOS 客户端无论是在地铁断网、锁屏挂起还是 Wi-Fi 切换 5G，重连时只需携带 `last_seen_seq`，即可**毫秒级无损补齐缺失的所有 Token、工具输出与审批请求**。

---

## 4. 远程网络架构深度选型：三轨自适应零配置方案

移动远程控制开发机最核心的痛点不是“连得上”，而是：**在家要极速、出门要免配置、换网不断流、锁屏能推送、安全零信任、且不抢占手机已有 VPN**。

### 4.1 三种网络路径深度对比

| 维度 | 轨道 1：同局域网 Wi-Fi 直连 | 轨道 2A：嵌入式 Tailscale (`libtailscale` / `TailscaleKit`) | 轨道 2B：系统 Tailscale App 协同 | 轨道 3：E2EE 轻量中继（含官方 Remote Control 思路） |
| :--- | :--- | :--- | :--- | :--- |
| **典型延迟（RTT）** | **1 - 5 ms** | **15 - 45 ms**（P2P 直连）/ 60 - 150 ms（DERP） | 同 2A | 40 - 120 ms（就近 Edge） |
| **网络拓扑要求** | 手机与 PC 在同一局域网（或 AWDL 点对点） | **任意网络**（5G/公司网/咖啡馆），自动 NAT 穿透 | 任意网络，需手机已装且开启 Tailscale App | **任意网络**（穿透最严苛企业防火墙，仅需 HTTPS 443 出站） |
| **是否占用 iOS 系统 VPN 槽位** | 否 | **否！（用户态 gVisor netstack，可与其他 VPN/代理共存）** | 是（占用 iOS 唯一 `NEPacketTunnelProvider`） | 否 |
| **配置门槛** | **极低**（扫码即连，Bonjour 自动发现） | **低**（App 内 OAuth 登录 Tailscale 账号一次） | 中（需单独装并管理 Tailscale 客户端） | **最低**（扫码配对即可，无需 Tailscale 账号） |
| **安全性** | TLS 1.3 + QR 公钥 Pinning | WireGuard 端到端加密 + Tailnet ACL | 同 2A + `tailscale serve` 自动可信证书 | **双层加密**：TLS + 应用层 `X25519/ChaCha20-Poly1305` 零知识密文 |
| **App 彻底杀后台后的推送** | 不支持 | 不支持（iOS 挂起用户态进程） | 不支持 | **原生支持**（Host → 极简无状态推送网关 → Apple APNs） |
| **App Store 审核风险** | 无（需声明 Local Network 用途） | **低**（无 VPN Extension，已有 SSH/远程类 App 过审先例） | 无 | 无 |

### 4.2 轨道 1：同局域网 Wi-Fi 极致直连方案（Bonjour + TLS 公钥 Pinning + QUIC）

针对“在家/办公室同局域网”场景，抛弃传统的手动输入 `192.168.1.x:8080` + 明文 HTTP：

1. **零配置发现（mDNS / Bonjour）**：
   - Host 端 Bridge 注册 Bonjour 服务 `_agy-remote._tcp`（TXT 记录附带 `device_id`、`proto_ver`、`pubkey_fp_prefix`，绝不暴露敏感信息）。
   - iOS 端使用 Apple 原生 `Network.framework` 的 `NWBrowser` 监听局域网服务，同时开启 `parameters.includePeerToPeer = true`，甚至在没有路由器的高铁/飞机上也可通过 Apple AWDL（点对点 Wi-Fi）直连 MacBook。
2. **一次扫码、永久信任（TOFU + SPKI Public Key Pinning）**：
   - 宿主机首次启动生成持久化的 **Ed25519 / P-256 身份密钥对**与自签 TLS 证书，在桌面展示一次性配对二维码：
     ```json
     {
       "v": 1,
       "host_id": "macbook-pro-m4-8f2a",
       "spki_sha256": "<base64-public-key-hash>",
       "pairing_secret": "<one-time-32-byte-secret>",
       "ts_hostname": "macbook.tailnet-xyz.ts.net",
       "relay_hint": "wss://relay.agy-go.dev/r/<channel-id>"
     }
     ```
   - iOS 端扫码后，通过 `sec_protocol_options_set_verify_block` 对局域网自签证书执行 **公钥指纹（SPKI SHA-256）强校验**。
   - **关键优势**：绑定的是“Bonjour Service Name + 公钥指纹”而非 IP 地址。即便路由器 DHCP 明天给 Mac 换了新 IP，或者证书到期轮换（只要公钥不变），iOS 端依然秒连且绝对防中间人攻击（MITM）。
3. **传输协议优选**：优先采用 **HTTP/3 (QUIC)** 或 **HTTP/2 over TLS 1.3**。`Network.framework` 原生支持 QUIC，多路复用彻底消除队头阻塞（Head-of-Line Blocking）——即使正在后台下载一张 10MB 的 Artifact 截图，前台的聊天 Token 流与终端按键回显依然丝滑零延迟。

### 4.3 轨道 2：Tailscale 跨网直连的两种工程形态（重点推荐 `TailscaleKit`）

Tailscale 是开发者群体远程连家里 Mac/Linux 的事实标准，但在 iOS 上有一个巨大痛点：**iOS 系统同一时间只允许开启一个系统级 VPN（`NEPacketTunnelProvider`）**。很多中国区及海外开发者手机上常年开着企业 VPN 或其他网络工具，切来切去极其痛苦。

#### 方案 2A（强烈推荐）：嵌入式用户态 `libtailscale` / `TailscaleKit`（基于 `tsnet`）

Tailscale 官方开源的 **[`tailscale/libtailscale`](https://github.com/tailscale/libtailscale)** 在 `/swift` 目录下已提供原生的 Swift 6 封装 **`TailscaleKit`**：

- **工作原理**：将 Go 的 `tsnet` 和 gVisor 用户态网络协议栈编译为 `.xcframework` 嵌入 iOS App 进程内。你的 App 自己作为一个独立的轻量级 Tailnet 节点（如 `iphone-agy-app.tailnet.ts.net`）加入用户的 Tailnet。
- **核心优势**：
  1. **零 VPN 冲突**：完全运行在用户态沙箱内，**不创建系统 VPN 配置**，与手机现有的任何 VPN/代理 100% 和平共处。
  2. **API 极其优雅**：`TailscaleKit` 内置 `URLSessionConfiguration.proxyVia(_:)`（通过进程内回环 SOCKS5 代理）及底层用户态 `Dial` 能力，可直接无缝喂给 `connect-swift` 和 `SwiftTerm`！
  3. **自动 NAT 打洞 + DERP 中继**：90% 以上场景直接建立端到端 WireGuard UDP 直连，复杂对称 NAT 下自动无感回落至 Tailscale 全球 DERP 节点。
- **架构注意项与解法**：
  - Go runtime 会为 iOS 包体积增加约 **12–18 MB**（对于专业开发工具完全可接受）。
  - App 退入后台约 30 秒后会被 iOS 挂起，用户态 `tsnet` 也会休眠 → 搭配**轨道 3 的极简 APNs 推送桥**唤醒用户；回到前台时 `tsnet` 500ms 内恢复会话并按 `event_seq` 补齐离线期间的所有消息。

#### 方案 2B（零体积兼容模式）：协同系统级 Tailscale App

如果用户本机已经运行官方 Tailscale 客户端：
- Host 端运行 `tailscale serve --bg https+insecure://localhost:<bridge_port>`（或原生 TLS），自动获得 Let's Encrypt 签发的合法 HTTPS 证书（`https://my-mac.tailnet-xyz.ts.net`）。
- iOS App 探测到系统路由表已包含 Tailscale 接口（`utun` 命中 `100.64.0.0/10`）时，**自动跳过启动嵌入式 `tsnet`**，直接走系统网络栈以原生 `URLSession` / `NWConnection` 直连，省电且复用系统长连接。

### 4.4 轨道 3：原生 Remote Control 启发与零知识 E2EE Relay（解决推送与严苛防火墙）

调研官方 Antigravity Remote Control 可以发现，纯直连方案（LAN + Tailscale）有两个天然盲区：
1. **iOS 后台推送盲区**：没有公网服务端，就无法向 Apple APNs 发起推送，导致“Agent 在家跑完测试或卡在命令审批时，手机收不到提醒”。
2. **极端受限网络 / 零 Tailscale 用户**：部分用户不想注册 Tailscale，或在只放行 HTTPS 443 端口的机场/企业内网中 UDP 打洞失败。

**最优补充方案（借鉴 `Happy Coder` + Cloudflare Workers / Durable Objects）**：
- 部署一个**完全开源、可一键自托管（如 1 条命令部署到 Cloudflare Workers / Fly.io）的极简无状态 Relay & Push Gateway**。
- **零知识端到端加密（Zero-Knowledge E2EE）**：配对时 iOS 与 Host 仅在本地交换公钥。所有经过 Relay 的数据帧均在应用层采用 **`X25519` 密钥协商 + `ChaCha20-Poly1305` AEAD 加密**。Relay 仅能看到加密后的 `channel_id` 和密文字节流，**绝对无法解密任何代码、Prompt 或聊天记录**。
- **仅传密文通知负载的 APNs 机制**：Host 需要发审批通知时，将通知内容用 iOS 端公钥加密后交由 Relay 触发 APNs（`mutable-content: 1`），iOS 端通过 **`UNNotificationServiceExtension`** 在手机本地解密还原出明文命令与审批按钮。**哪怕推送通道也做到端到端保密！**

### 4.5 开创性设计：「Smart Multipath Transport」多路径竞速与无缝迁移

```mermaid
sequenceDiagram
    participant App as iOS Multipath Engine
    participant LAN as 轨道1: Bonjour LAN
    participant TS as 轨道2: Tailscale (Kit/Sys)
    participant Relay as 轨道3: E2EE Relay
    participant Host as PC Agy-Go Bridge

    Note over App: 用户打开 App 或网络发生变化 (NWPathMonitor)
    par 并行探测竞速 (Happy Eyeballs 策略)
        App->>LAN: 1. 优先尝试 mDNS + TLS 1.3 (0ms 启动)
        App->>TS: 2. 若 LAN 150ms 未就绪，启动 Tailscale Dial
        App->>Relay: 3. 若 TS 800ms 未就绪，回落 E2EE WebSocket
    end

    LAN-->>App: 握手成功 (RTT 3ms) -> 选中 LAN 为主通道
    App->>Host: SubscribeSession(session_id, after_seq=1042)
    Host-->>App: 补发 seq 1043..1050 + 持续流式推送

    Note over App,Host: 用户走出家门：Wi-Fi 断开，切换 5G
    App->>App: NWPathMonitor 检测到接口切换
    App->>TS: 自动拉起 Tailscale P2P 连接
    TS-->>App: 握手成功 (RTT 28ms)
    App->>Host: ResumeStream(session_id, after_seq=1089)
    Host-->>App: 从 seq 1090 无缝续传，UI 零闪烁、不丢字
```

**工程亮点**：上层 SwiftUI 视图和状态机完全不知道底层走的是 Wi-Fi、Tailscale 还是 Relay，它只消费一条带有单调序号的 `AsyncThrowingStream<AgentEvent, Error>`；顶部状态胶囊用极克制的微小指示灯呈现当前链路质量（`● LAN 3ms` / `● Tailscale P2P 24ms` / `● Relay E2EE`）。

---

## 5. iOS 原生客户端技术架构与开源库精准选型

### 5.1 工程架构与状态管理：Modern `@Observable` + Actor 分层（SPM Monorepo）

在 2026 年的 Swift 6 + iOS 18/26/27 生态中，对比 **TCA (The Composable Architecture)** 与 **Swift 原生 `@Observable` + Actor Domain Layer**：

- **为什么推荐「SPM 模块化 + `@Observable` Store + Strict Concurrency Actor」而非重型 TCA**：
  - 高频流式 Token 到达（50–150 chunks/sec）与 `SwiftTerm` 终端输出在纯单向 Action Reducer 架构下极易触发高频值拷贝与主线程瓶颈。
  - 采用 **Actor 隔离协议与状态归并**（例如在后台 `StreamCoalescerActor` 中按 16ms/33ms 节流合并增量 Token，再通过 `@MainActor` 精准触发单个活跃 Block 的 `@Observable` 细粒度失效），既享受 Swift 6 编译期零数据竞争保障，又能稳住 ProMotion 120Hz 帧率。

**推荐 Swift Package 模块划分**：
```text
AgyGo-iOS/
├── App/                      # iOS/iPadOS 入口、Liquid Glass 导航、Scene 生命周期
├── Extensions/
│   ├── LiveActivityWidget/   # ActivityKit 灵动岛 & 锁屏实时状态
│   ├── NotificationService/  # E2EE 推送本地解密 (UNNotificationServiceExtension)
│   ├── ShareExtension/       # 跨 App 分享文件/报错截图直接发给 Agent
│   └── AppIntentsExtension/  # Siri / Action Button / Shortcuts
└── Packages/
    ├── AgyProtocol/          # Protobuf 生成代码 + connect-swift 客户端
    ├── AgyTransport/         # Smart Multipath (NWBrowser + TailscaleKit + E2EE Relay)
    ├── AgyPersistence/       # GRDB SQLite WAL Event Store & 离线草稿
    ├── AgyDomain/            # Session/Project/Approval/Swarm 领域模型与流合并 Actor
    ├── AgyMarkdown/          # 流式 Markdown + LaTeX + 代码块渲染组件
    ├── AgyCodeDiff/          # SwiftTreeSitter + Runestone Diff 审阅器
    ├── AgyTerminal/          # SwiftTerm 封装 + 移动端快捷键条
    └── AgyDesignSystem/      # Liquid Glass 令牌、触感反馈、动效曲线
```

### 5.2 五大核心体验引擎的开源库最佳选型

#### 1. 高性能 120Hz 流式 Markdown & 富文本渲染引擎
LLM 流式回复是 iOS 聊天类 App 最容易掉帧和闪烁的重灾区。
- **首选库**：**[`Microsoft/SwiftStreamingMarkdown`](https://github.com/microsoft/SwiftStreamingMarkdown)**（专为 ChatGPT/Claude 级别流式 LLM 体验打造的开源 SwiftUI 渲染库，内置增量流式解析、LaTeX 数学公式、表格、代码高亮与内联引用，无文本重排跳动）。
- **备选/定制方案**：基于 Apple 官方 **[`apple/swift-markdown`](https://github.com/apple/swift-markdown)**（CommonMark/GFM CMark AST）配合 **`Textual`** 或 **`1amageek/swift-markdown-ui`**，并实现**「两段式块级冻结算法（Two-Phase Block Freezing）」**：
  - 将流式文本切分为已完成块（`FrozenBlocks: [MarkdownBlock]`，带稳定 ID，彻底缓存渲染结果，绝不重新布局）+ 末尾唯一活跃块（`ActiveTailBlock`，每 32ms 合并刷新）。
- **混合渲染边界（严控 WebView 使用）**：
  - 95% 的核心界面（消息流、思考链、Tool Call 卡片、Approval 审批条、表格、代码块）**100% 原生 SwiftUI/UIKit**。
  - 仅针对 **Mermaid 流程图/时序图、HTML Auxiliary Pane、Generative UI 交互组件**，在内存中预热一个轻量级沙箱 `WKWebView` 池（禁用非必要外网访问，透明背景无缝融入系统深浅色主题）。

#### 2. 工业级代码阅读与 Git Diff 审阅引擎
- **首选组合**：
  - **[`ChimeHQ/SwiftTreeSitter`](https://github.com/ChimeHQ/SwiftTreeSitter)**（Matt Massicotte 维护）：基于 Tree-sitter 的增量语法树解析，远胜正则高亮。
  - **[`simonbs/Runestone`](https://github.com/simonbs/Runestone)**（UIKit 高性能文本引擎，封装为 `UIViewRepresentable`）或 **[`CodeEditApp/CodeEditSourceEditor`](https://github.com/CodeEditApp/CodeEditSourceEditor)**（原生 SwiftUI 且自带 Diff/Minimap 生态）：负责超大代码文件（数万行）的平滑滚动与行号/背景高亮装饰。
  - **[`appdecentral/HighlightSwift`](https://github.com/appdecentral/HighlightSwift)**：用于聊天气泡内小型静态代码片段的极速着色彩色显示。
- **移动端专属 Diff 交互**：
  - 默认采用 **Unified Diff（单栏紧凑视图）**，iPad 横屏自动切换 **Split Diff（双栏对比）**。
  - 行内字符级差异高亮（Word-level Diff），支持**点击某一行代码直接“引用并回复给 Agent”**（自动填入 `@file.swift:L42-L50` 上下文）。

#### 3. 原生交互式终端模拟器
- **唯一推荐标准**：**[`migueldeicaza/SwiftTerm`](https://github.com/migueldeicaza/SwiftTerm)**
  - 完整支持 VT100 / xterm-256color / 真彩色 ANSI / 鼠标事件 / 分屏 TUI（如 `vim`、`htop`、`lazygit`、`agy` TUI）。
  - 针对移动端补充自研的 **Floating Terminal Accessory Bar**（可左右滑动的快捷键条：`Esc`、`Tab`、`Ctrl` 粘滞键、`↑↓←→`、`|`、`~`、`/clear`）与手势缩放字号（实时同步向宿主机发送 PTY `TIOCSWINSZ` 窗口尺寸变更事件）。

#### 4. RPC、网络与并发库
- **[`connectrpc/connect-swift`](https://github.com/connectrpc/connect-swift)**：Buf 官方维护，支持 Connect / gRPC / gRPC-Web，与宿主机 Go Bridge (`connect-go`) 及 Antigravity Language Server 保持 100% 协议同源。
- **[`tailscale/libtailscale`](https://github.com/tailscale/libtailscale) (`TailscaleKit`)**：嵌入式用户态 Tailscale 节点。
- **`Apple CryptoKit` + `Network.framework`**：原生硬件加速的 `X25519`、`ChaCha20-Poly1305`、`SHA256`、`NWBrowser`、`NWConnection`（QUIC/TLS 1.3），零第三方加密依赖。

#### 5. 本地离线持久化与语音多模态
- **[`groue/GRDB.swift`](https://github.com/groue/GRDB.swift)**：相比 SwiftData，GRDB 对 SQLite WAL 并发读写、全文检索（FTS5 搜索历史对话/代码）、以及 Append-only Event Log 的游标查询控制力更强，性能可预测。
- **语音输入**：优先采用 iOS 系统级 `Speech` / `SpeechAnalyzer`（零模型下载、极低功耗），并可选集成 **[`argmaxinc/WhisperKit`](https://github.com/argmaxinc/WhisperKit)**（CoreML Neural Engine 端侧运行，对中英混合编程术语如 “refactor SwiftUI Observable macro” 识别率显著优于通用听写）。

---

## 6. 统一移动通信协议设计草案（`agy_remote.proto`）

为了让 iOS 客户端与宿主机 Bridge 彻底解耦，并支持断网无损续传、多端并行、完整工具审批和 PTY 终端，建议采用如下精简而完备的 ConnectRPC 接口定义：

```protobuf
syntax = "proto3";
package agy.remote.v1;

service RemoteControlService {
  // 1. 宿主握手、能力协商与系统健康状态
  rpc Handshake(HandshakeRequest) returns (HandshakeResponse);

  // 2. 项目与会话管理（透传/聚合官方 ConversationService + 本地 Workspaces）
  rpc ListProjects(ListProjectsRequest) returns (ListProjectsResponse);
  rpc ListConversations(ListConversationsRequest) returns (ListConversationsResponse);
  rpc CreateConversation(CreateConversationRequest) returns (Conversation);
  rpc UpdateConversation(UpdateConversationRequest) returns (Conversation);

  // 3. 核心事件流（Server Streaming，带单调序号支持断线毫秒级无损续传）
  rpc SubscribeEvents(SubscribeEventsRequest) returns (stream AgentEventEnvelope);

  // 4. 用户交互控制（发送 Prompt / 附件 / 取消 / 权限审批 / 多选题回答）
  rpc SendPrompt(SendPromptRequest) returns (SendPromptResponse);
  rpc CancelRun(CancelRunRequest) returns (CancelRunResponse);
  rpc SubmitApproval(SubmitApprovalRequest) returns (SubmitApprovalResponse);
  rpc AnswerQuestion(AnswerQuestionRequest) returns (AnswerQuestionResponse);

  // 5. 辅助面板能力（Git Diff / 文件搜索 @Mention / Artifact 读取）
  rpc GetWorkspaceDiff(GetWorkspaceDiffRequest) returns (GetWorkspaceDiffResponse);
  rpc SearchWorkspaceContext(SearchContextRequest) returns (SearchContextResponse);
  rpc ReadArtifact(ReadArtifactRequest) returns (ReadArtifactResponse);

  // 6. 交互式终端（Bidirectional Streaming，直连宿主机 PTY）
  rpc AttachTerminal(stream TerminalInput) returns (stream TerminalOutput);
}

message SubscribeEventsRequest {
  string conversation_id = 1;
  uint64 after_sequence = 2; // 断网重连/跨网络切换核心游标
}

message AgentEventEnvelope {
  uint64 sequence = 1;
  int64 timestamp_ms = 2;
  string conversation_id = 3;
  oneof payload {
    ThinkingDelta thinking = 10;
    TextDelta text = 11;
    ToolCallEvent tool_call = 12;
    ApprovalRequestEvent approval_request = 13; // 触发 Sticky Card & 灵动岛 & APNs
    QuestionPromptEvent question_prompt = 14;
    SubagentStateEvent subagent_state = 15;
    ArtifactUpdatedEvent artifact_updated = 16;
    DiffSummaryEvent diff_summary = 17;
    RunStateChangedEvent run_state = 18;
  }
}
```

---

## 7. 安全、隐私与 App Store 合规架构（Security by Design）

1. **Zero Token Handling（零云端凭据暴露）**：
   - 用户的 Google OAuth 令牌、Gemini API Key、GitHub SSH Key、数据库密码**永远留在 PC 宿主机上**，绝不传输到 iOS 端，更绝不经过任何中继服务器。
   - iOS 端仅通过扫码配对获得与该宿主机绑定的 **Ed25519 设备证书/密钥**，存储在 iOS **Secure Enclave / Keychain**（属性 `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`）。
2. **三层纵深加密**：
   - 局域网层：TLS 1.3 + 公钥指纹（SPKI）强校验。
   - Tailscale 层：WireGuard 内核/用户态端到端加密 + Tailnet ACL 设备权限隔离。
   - Relay & 推送层：`X25519` + `ChaCha20-Poly1305` 应用层密文封装，APNs 通知经 `UNNotificationServiceExtension` 本地解密。
3. **高危工具调用生物识别锁**：
   - Bridge 对即将审批的命令做静态风险分类（如含 `rm`、`git push --force`、`sudo`、越出 workspace 路径写文件、生产环境变量操作），标记 `risk_level = HIGH`。
   - iOS 客户端对 `HIGH` 级审批强制触发 **Face ID / Touch ID (`LAContext`)**，防止误触或他人借用手机时意外授权危险操作。
4. **App Store 审核合规红线检查**：
   - **禁止动态下发可执行代码**：所有 Artifact / HTML 辅助预览仅限于只读展示或受控沙箱渲染，不热更新原生 App 业务逻辑。
   - **明确权限文案**：在 `Info.plist` 清晰说明 `NSLocalNetworkUsageDescription`（发现局域网内开发机）、`NSBonjourServices`（`_agy-remote._tcp`）、`NSCameraUsageDescription`（扫描桌面配对码与拍照提问）、`NSMicrophoneUsageDescription`（语音输入）。
   - **嵌入式 `libtailscale` 合规**：因采用纯用户态 `tsnet` 且不声明 `NEPacketTunnelProvider`，不触发 VPN 特殊权限审核门槛，只需确保 OAuth 登录走标准 `ASWebAuthenticationSession`。

---

## 8. 分阶段工程落地路线图（Phased Roadmap）

建议采用 **4 个里程碑、约 10–12 周** 的渐进式迭代路线，每一阶段都能产出可日用的真实版本：

### Phase 0：协议验证与宿主机 Bridge MVP（第 1–2 周）
- **目标**：验证通往 Antigravity 的标准数据通路，跑通本机端到端事件流。
- **交付物**：
  - Go 编写的 `agy-bridge` CLI 守护进程：
    - 集成 `connect-go` 实现 `RemoteControlService`。
    - 接入官方 `ConversationService` + `ACP` 驱动 `agy` + `fsnotify` 监听 `transcript.jsonl` / Artifacts。
    - 内置 Bonjour 广播（`_agy-remote._tcp`）、自签 TLS 证书生成与终端二维码输出。
  - 验证标准：用测试脚本扫码后，可通过局域网加密通道创建会话、实时接收流式文本/思考链并完成一次工具审批。

### Phase 1：iOS 核心对话 + 审批 + 局域网直连 MVP（第 3–5 周）
- **目标**：打造“在家/办公室就能每天用起来”的极致流畅原生 iOS 客户端。
- **交付物**：
  - Swift 6 + SwiftUI 模块化工程（`AgyProtocol` / `AgyTransport` / `AgyPersistence` / `AgyMarkdown`）。
  - 二维码扫描配对 + `NWBrowser` 局域网自动发现 + TLS 公钥 Pinning。
  - 120Hz 流式聊天画布（`SwiftStreamingMarkdown` + Thinking 折叠 + Tool Call 卡片）。
  - Sticky Approval Card 权限审批 + 模型与 Thinking Level 切换 + GRDB 离线缓存。

### Phase 2：对齐 PC 端 2.0 完整工作台体验（第 6–8 周）
- **目标**：补齐 Auxiliary Pane 全家桶，让手机端具备真正的代码审阅与排障生产力。
- **交付物**：
  - **Files Changed（Git Diff 审阅）**：集成 `SwiftTreeSitter` + `Runestone`/`CodeEditSourceEditor`，支持 Hunk 审阅与点选代码行引用回复。
  - **交互式终端**：集成 `SwiftTerm` + 宿主机 `creack/pty` 双向流 + 移动端快捷键条。
  - **Artifacts & Mermaid 预览**：原生 Markdown Artifact 审阅 + 沙箱 `WKWebView` 渲染 Mermaid/HTML 辅助视图。
  - **上下文增强**：`@` 文件/会话/终端/规则模糊搜索器、`/` Slash Command 面板、图片/文件上传、Subagent/Swarm 层级树视图。

### Phase 3：跨网随行与 iOS 系统级杀手体验（第 9–11 周）
- **目标**：走出局域网、走出 App 界面，实现全天候无感随行编程。
- **交付物**：
  - 集成 **`TailscaleKit`（`libtailscale`）** 与系统 Tailscale 自动探测。
  - 实现 **Smart Multipath Transport**（LAN ↔ Tailscale ↔ E2EE Relay 无感切换与 `event_seq` 零丢字续传）。
  - 部署开源极简 **E2EE Relay + APNs 推送网关** + `UNNotificationServiceExtension` 本地解密 + 锁屏一键审批。
  - 接入 **Live Activities & 灵动岛**、**App Intents / Action Button 语音派单**、端侧语音输入（`SpeechAnalyzer` / `WhisperKit`）。

### Phase 4：专业打磨与生态延展（第 12 周+）
- **目标**：面向极客开发者与团队的长期演进。
- **交付物**：
  - macOS 宿主机精美 Menu Bar App（一键开机自启、防休眠 `caffeinate` 开关、连接设备审计与一键吊销）。
  - iPadOS 三栏专业工作台 + 外接键盘快捷键（`⌘K`、`⌘.`）。
  - 多宿主机集群切换（家里的 Mac Studio + 办公室 MacBook + 云端 Linux Devbox）。
  - 依托 ACP 协议扩展为多引擎中枢（原生支持 Antigravity 的同时，可选接入 Claude Code / Codex / Gemini CLI）。

---

## 9. 关键技术风险与前瞻性对策

| 潜在风险 | 影响程度 | 应对策略 |
| :--- | :--- | :--- |
| **Antigravity 本地接口或文件格式升级** | 高 | 将 Antigravity 对接完全隔离在 Bridge 的 `Adapter` 接口之后；优先使用公开 `ConversationService` 和开放标准 `ACP`，对 `transcript.jsonl` 采用防御性容错解析，升级时仅需更新宿主机 Bridge 无需等待 iOS App Store 审核 |
| **Mac 宿主机合盖/休眠导致远程失联** | 高 | macOS 宿主机 Menu Bar App 集成 `IOPMAssertion`（等效 `caffeinate -di`）按需保活（有活跃 Agent 运行时自动防休眠，空闲后释放省电），并在 iOS 端显式展示宿主机电量与在线状态 |
| **iOS 后台严格限制导致长连接断开** | 中-高 | 不与 iOS 后台策略对抗（严禁滥用无声音频/假 VoIP 保活以免被拒审）；完全依靠 **事件序号游标（`after_sequence`）+ APNs 交互推送 + Live Activity Push-to-Update** 实现“看似一直在线”的流畅体验 |
| **移动端弱网 / 高铁切基站频繁丢包** | 中 | 传输层结合 QUIC/HTTP2 保活探测与指数退避重连，用户输入支持本地 SQLite 乐观入队（Optimistic Outbox），网络恢复自动幂等重发（带 `client_msg_id` 去重） |
| **大体积代码 Diff / 超长终端日志爆内存** | 中 | Host 端对 Diff 实行按文件懒加载（先推文件列表与变更行数，点击文件再拉取 Hunk），终端日志采用环形缓冲区（Ring Buffer，如默认保留最近 5,000 行）并支持分页回拉 |

---

## 10. 参考开源项目与权威资料索引

- **Antigravity 官方文档与开放生态**
  - Antigravity Docs & Remote Control：`https://antigravity.google`
  - Antigravity Python SDK：`https://github.com/google-antigravity/antigravity-sdk-python`
  - Agent Client Protocol (ACP) 规范与多语言 SDK：`https://github.com/agentclientprotocol/agent-client-protocol`
- **Antigravity 与 AI Agent 远程控制参考项目**
  - `L1M80/porta`（ConnectRPC 轻量远程桥接 & Zero Token Handling 范式）
  - `slopus/happy` / `happier-dev/happier`（本地 CLI + 零知识 E2EE Relay + 移动端标杆）
  - `amantus-ai/vibetunnel`（原生 PTY 捕获与 Git Worktree 追踪参考）
  - `omnara-ai/omnara`（Append-only Event Sourcing 会话架构参考）
- **核心网络与协议开源库**
  - `tailscale/libtailscale`（含官方 Swift 6 `TailscaleKit` 用户态嵌入式 Tailscale）：`https://github.com/tailscale/libtailscale`
  - `connectrpc/connect-swift`（Buf 官方 Swift ConnectRPC SDK）：`https://github.com/connectrpc/connect-swift`
  - `connectrpc/connect-go`（Go 端 ConnectRPC 服务端）：`https://github.com/connectrpc/connect-go`
- **iOS 原生高性能 UI 与工具库**
  - `microsoft/SwiftStreamingMarkdown`（LLM 流式 Markdown / LaTeX 渲染）：`https://github.com/microsoft/SwiftStreamingMarkdown`
  - `apple/swift-markdown`（Apple 官方 CommonMark/GFM 解析器）：`https://github.com/apple/swift-markdown`
  - `migueldeicaza/SwiftTerm`（iOS/macOS 原生 VT100/xterm 终端）：`https://github.com/migueldeicaza/SwiftTerm`
  - `ChimeHQ/SwiftTreeSitter`（Tree-sitter Swift 增量高亮）：`https://github.com/ChimeHQ/SwiftTreeSitter`
  - `simonbs/Runestone`（iOS 高性能文本/代码视图）：`https://github.com/simonbs/Runestone`
  - `CodeEditApp/CodeEditSourceEditor`（SwiftUI 源码与 Diff 编辑器组件）：`https://github.com/CodeEditApp/CodeEditSourceEditor`
  - `groue/GRDB.swift`（工业级 SQLite WAL 持久化框架）：`https://github.com/groue/GRDB.swift`
  - `argmaxinc/WhisperKit`（Apple Silicon 端侧语音识别）：`https://github.com/argmaxinc/WhisperKit`
