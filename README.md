# 哈基信使 · AGY Pulse

Antigravity 六号位家族插件：**零 Token 主动情报巡检 + 永久侧边栏消息流 + 双模对话**。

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
  - **模式 1（零额外成本 · 主会话联动）**：在右侧分屏面板（`aux_pane`）点击「展开深聊」或「转存随笔」，直接把情报上下文发给当前 Antigravity 会话深挖或落盘哈基随笔。
  - **模式 2（可选 API · 侧边栏原地直聊）**：在设置页填入 Gemini 或 OpenAI 兼容 API Key（仅存本机 `~/.agy-pulse/secrets.json`），即可直接在侧边栏底部输入框与哈基信使原地问答，并自动附带脱敏后的 `agy-memory` / `agy-scratchpad` 只读摘要（严格跳过影子置顶小抄）。
- **极薄开场未读路标（`SessionStart`）**
  - 无未读情报时 **0 字符静默**，完全不伤 KV-Cache；仅当存在未读情报时注入 ≤350 字符的极薄路标。

## 数据隔离与隐私边界

- 插件程序安装目录：`~/.gemini/config/plugins/agy-pulse/`
- 独立数据目录（支持 `AGY_PULSE_HOME` 覆盖）：`~/.agy-pulse/`
  - `config.json`：巡检周期、追踪清单、直聊非敏感配置
  - `secrets.json`：可选 API Key（独立文件、`0o600` 权限，绝不返回给模型或写入快照）
  - `messages.jsonl`：永久消息时间线与去重索引
  - `state.json`：巡检水位线与已见 `dedupeKey` 记录

## 安装与开发命令

```bash
npm install
npm run build:ui
npm test
npm run install:plugin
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

## Antigravity 开源插件家族与联动

- [`agy-ctx-guard`](https://github.com/cishengfu/agy-ctx-guard)：哈基的上下文哨兵 · 上下文保护与无缝续接守卫（自动检测并协同 `agy-memory` 提示收口）
- [`farsight`](https://github.com/cishengfu/farsight)：哈基的远视主义 · 小步快跑但先看终局的架构协作约束
- [`agy-memory`](https://github.com/cishengfu/agy-memory)：哈基秘书 · 跨工作区长期记忆、跨区主题双链与清醒梦体检（向本项目直聊提供只读背景摘要）
- [`agy-pocket`](https://github.com/cishengfu/agy-pocket)：随身哈基米 · U 盘端到端加密便携随身包与借机清痕还原（支持打包同步家族插件配置与数据）
- [`agy-scratchpad`](https://github.com/cishengfu/agy-scratchpad)：哈基随笔 · 零 Hook 侧边栏灵感暂存本与影子置顶小抄（支持接收本项目情报转存，并向本项目直聊提供非影子条目只读摘要）
- [`agy-pulse`](https://github.com/cishengfu/agy-pulse)：哈基信使 · 零 Token 主动情报巡检、永久侧边栏消息流与双模对话（**本项目**）

## License

[MIT](./LICENSE)
