<div align="center">
  <img src="./assets/logo.png" width="140" alt="哈基信使 · AGY Pulse" />
  <h1>哈基信使 · AGY Pulse</h1>
  <p>Antigravity 六号位家族插件：零 Token 主动情报巡检、永久侧边栏消息流与双模对话</p>
  <p>
    <img src="https://img.shields.io/badge/version-v0.2.0-blue?style=flat-square" alt="version" />
    <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="license" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="node" />
    <img src="https://img.shields.io/badge/collector-zero%20token-purple?style=flat-square" alt="zero-token" />
  </p>
</div>

灵感来自「主动型后台个人助理（dot）」的体验，但专为本地 IDE 与低额度消耗而重新设计：底层由**零 LLM Token 的确定性采集器**静默盯梢外部动态并沉淀到统一时间线；只有当你点开侧边栏看消息、发给主会话深聊或启用可选轻量直聊 API 时，才按需触发 AI 能力。

## 核心特性

- **零 Token 主动采集（V1：GitHub 双管齐下）**
  - **Watchlist 仓库 Release 追更**：把关心的开源项目（支持 `owner/repo` 或完整 GitHub URL）加入追踪清单，自动捕获新版 Release 摘要与直达链接。
  - **外部 Issue 自动追踪 + 顺藤摸瓜**：基于本机已登录的 `gh` CLI 自动扫描你近期参与过的外部仓库 Issue 新评论或关闭状态，并顺手核查对应外部仓库最近 60 天内是否有新版 Release。
  - **进程内静默定时 + 手动单次脚本**：MCP Server 默认每 60 分钟后台零 Token 静默巡检一次；也可随时点击面板「立即巡检」或运行 `npm run poll`。
- **dot 风格永久侧边栏消息流（双模对话 + 版面自由避让）**
  - 默认以 **dot 式口语短气泡**推送播报，点击气泡原地同宽展开完整正文、来源注记与全套操作栏；
  - 顶栏「**↔ 版面**」支持**自由左右留白**与**对称居中缩放**双模式调节及一键预设（含右侧留白避让桌面挂件），设置持久保存在 `~/.agy-pulse/config.json`；
  - 所有情报与回复均持久化存储在本地 `~/.agy-pulse/messages.jsonl`，跨工作区、跨会话永久保留，不占用主会话宝贵的上下文窗口。
  - **模式 1（零额外成本 · 主会话联动 & 直转随笔/秘书）**：在右侧分屏面板（`aux_pane`）点击「展开深聊」把情报上下文转交当前 Antigravity 会话；任意视图（全屏与分屏）均支持单条点击「转存」或开启「☑ 多选整理」批量合并，零 Token 生成可微调的预览草稿并写入 `agy-scratchpad` / `agy-memory`。
  - **模式 2（可选 API · 原地直聊 & AI 归纳分流）**：在设置页填入 Gemini 或 OpenAI 兼容 API Key（仅存本机 `~/.agy-pulse/secrets.json`），即可直接在侧边栏底部输入框原地问答，或点击「✨ AI 整理分流」自动提炼标题/核心结论并推荐目标插件；**必须先经弹窗预览微调并确认，绝不静默污染记忆库**（支持随笔 / 秘书 / `linkedMemoryId` 双写互绑）。
- **极薄开场路标 + 哨兵式主动来信轻提醒（`SessionStart` + `PreInvocation`）**
  - 无未读情报时 **0 字符静默**，完全不伤 KV-Cache；开场有未读时仅注入极薄路标。
  - 长会话中途一旦入箱新未读消息，`PreInvocation` 会在当前会话回复末尾轻快附上一句报信提醒（「有新的消息来啦！给你放到信箱里了！」）；同批未读单会话只提醒 1 次防刷屏，全部标已读后自动静默。

## 数据隔离与隐私边界

- 插件程序安装目录：`~/.gemini/config/plugins/agy-pulse/`
- 独立数据目录（支持 `AGY_PULSE_HOME` 覆盖）：`~/.agy-pulse/`
  - `config.json`：巡检周期、追踪清单、直聊非敏感配置
  - `secrets.json`：可选 API Key（独立文件、`0o600` 权限，绝不返回给模型或写入快照）
  - `messages.jsonl`：永久消息时间线与去重索引
  - `state.json`：巡检水位线与已见 `dedupeKey` 记录

## 安装与开发命令

> 🤖 **懒人一键安装**：直接把下面这句话发给 Antigravity，让 Agent 替你克隆、验测并装好：
> ```text
> 请帮我把 https://github.com/cishengfu/agy-pulse 克隆到本地，先跑完 node --test test/all.test.mjs 确认全绿，再运行 node scripts/install.mjs 完成安装（仓库已内置构建好的 ui/pulse.html，无需额外 npm install）。
> ```

```bash
git clone https://github.com/cishengfu/agy-pulse.git
cd agy-pulse

# 仅修改前端源码并重新构建面板时才需要（仓库已内置预打包 ui/pulse.html）
npm install && npm run build:ui

# 运行全量单元测试与安装到 ~/.gemini/config/plugins/agy-pulse
node --test test/all.test.mjs
node scripts/install.mjs
```

手动执行一次零 Token 巡检：

```bash
npm run poll
```

## 后续可插拔 Collector 路线图（V1.5 / V2 预留门）

已在 `config.json`、`messages.jsonl` 统一信封与 `lib/collectors/index.mjs` 中预留标准扩展槽位：
- `gmail`：账号安全提醒、应用授权变动、重要账单与 GitHub 邮件通知哨兵
- `rss`：长尾兴趣雷达（动画官网、作品连载、技术博客 RSS，撞上节点时唤醒）
- `local`：本机工作区 Git 未推送改动、版本更新与定时复查哨兵

## 🐱 哈基开源插件家族与联动

六款插件全部采用「毛绒简笔白猫」视觉与独立数据目录，**零侵入可单独安装**，组合使用时按需自动联动：

| 插件 | 仓库 | 核心定位 | 家族联动亮点 |
| :--- | :--- | :--- | :--- |
| **哈基秘书** | [`agy-memory`](https://github.com/cishengfu/agy-memory) | 跨工作区长期记忆、主题 `[[双链]]`、清醒梦体检与多端分片同步 | 记忆核心中枢：与随笔条件联动防走歪，为信使直聊提供只读摘要，被随身哈基米全量加密带走 |
| **随身哈基米** | [`agy-pocket`](https://github.com/cishengfu/agy-pocket) | U 盘 AES-256-GCM 加密随身包、永久换机与借机零残留清痕还原 | 统一打包同步全家族插件、记忆库、随笔本与哨兵配置，并支持借机增量归巢合并 |
| **哈基随笔** | [`agy-scratchpad`](https://github.com/cishengfu/agy-scratchpad) | 零 Hook 侧边栏双栏 Markdown 暂存本与影子置顶常驻小抄 | 与哈基秘书条件性双写并只读探测墓碑自动清理，接收哈基信使一键转存情报 |
| **哈基信使（当前项目）** | [`agy-pulse`](https://github.com/cishengfu/agy-pulse) | 零 Token GitHub 主动情报巡检、永久侧边栏消息流与双模对话 | 消息流不占主会话上下文；直聊可只读参考记忆与随笔摘要（跳过影子小抄），支持一键转存随笔 |
| **哈基的上下文哨兵** | [`agy-ctx-guard`](https://github.com/cishengfu/agy-ctx-guard) | 零依赖黄金舒适区双标尺 Token 水位监控与三档防降智提醒 | 高水位时自动探测本机是否安装哈基秘书，提示收口沉淀并无缝新开会话交接 |
| **哈基的远视主义** | [`farsight`](https://github.com/cishengfu/farsight) | 轻量全局架构协作规则：先看终局、小步快跑、低成本顺手留门 | 配合哈基秘书沉淀架构决定，用哈基随笔承接显式标出的「暂缓项与预留门」 |

## License

[MIT](./LICENSE)
