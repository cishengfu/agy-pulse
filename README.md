<div align="center">
  <img src="./assets/logo.png" width="140" alt="哈基信使 · AGY Pulse" />
  <h1>哈基信使 · AGY Pulse</h1>
  <p>Antigravity 六号位家族插件：零 Token 主动情报巡检、永久侧边栏消息流与双模对话</p>
  <p>
    <img src="https://img.shields.io/badge/version-v0.6.0-blue?style=flat-square" alt="version" />
    <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="license" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="node" />
    <img src="https://img.shields.io/badge/collector-zero%20token-purple?style=flat-square" alt="zero-token" />
  </p>
</div>

灵感来自「主动型后台个人助理（dot）」的体验，但专为本地 IDE 与低额度消耗而重新设计：底层由**零 LLM Token 的确定性采集器**静默盯梢外部动态并沉淀到统一时间线；只有当你点开侧边栏看消息、发给主会话深聊或启用可选轻量直聊 API 时，才按需触发 AI 能力。

> 📖 延伸阅读：[详细原理、装与没装对照与大白话指南（docs/GUIDE.md）](./docs/GUIDE.md)

## 核心特性

- **零 Token 多源主动采集（GitHub + RSS + 本地仓库与复查 + Gmail 受控入箱）**
  - **GitHub 只读追踪**。打开「追踪清单」可查看上次识别的 `gh` 账号、标星覆盖数和各项开关。自动追更已标星的公开仓库，默认最多 100 个，首次只记录当前版本。另可查看近 90 天参与的外部 Issue 回复、关闭动态和关联仓库近 60 天的 Release，或手动加入未标星仓库和有权访问的私有仓库。`github.excludeRepos` 只排除标星追更。消息上的标星提醒只提供仓库主页链接，插件不会替你点 Star。
  - **RSS / Atom 长尾兴趣雷达（`rss`）**：零依赖原生解析 RSS 2.0 / Atom 1.0，支持可选关键词过滤（仅命中关键词才推送）、SSRF 内网/重定向拦截、1 MiB 体积限制与首次订阅 3 条基线防刷屏。
  - **本机工作区 Git 与到期复查哨兵（`local`）**：纯只读 `git` 检测指定仓库「领先远端未推送」与「超时未提交脏工作区」（默认持续 ≥ 12 小时才报，防写代码途中刷屏），并支持 `YYYY-MM-DD` 到期复查日期提醒。
  - **Gmail 受控入箱（`gmail` / `pulse_ingest`）**：不在本机保存邮箱密码或裸连 IMAP；由主会话或 `/schedule` 调官方 `gmail` 插件只读筛选重要安全/账单/GitHub 邮件后安全投递入箱（严格过滤非 `mail.google.com` 链接并按 `messageId` 去重）。
  - **B 站收藏夹、合集与视频列表零 Cookie 雷达（`bilibili`）**：免登录 Cookie 跟踪关注 UP 主与公开收藏夹/合集/旧版视频列表（`series`）新视频（`season` 大合集默认携带 `sort_reverse=true` 拉取最新期并兼容原生倒序合集自动回查，且防手动调序误退回老期）；支持收藏夹**自动三路分拣引擎**（`triageMode: "three_way"`，方案 1A 稳妥半自动提级：既有合集去重拦截、工具/攻略/整合包跳过视频下载仅写入纯文字轻索引 `triage-notes.jsonl`、新发现官方合集先保底收单期并推防刷屏提级确认卡片且支持 `upgrade_series` 一键升级为追更源、其余单期精华自动落盘，支持数据目录外置 `fav-triage-rules.json` 自定义黑白名单与分区）；识别教程类视频后可一键「送去学习」入队 `agy-engineer`，并与工程队列跨状态强去重；支持白名单 `autoPorter` 自动入队与气泡一键「交给搬运工」联动 `agy-porter`，并在搬运入库确认成功后支持**自动静默已读三连销账**（通用配置 `collectors.bilibili.autoReadOnPorterSuccess` 默认开启：自动将源 B 站追更消息、全成功入库回执与已完全恢复的旧失败回执静默留档为 `read: true`，混合批次/失败/待审批与其余常规渠道仍保持 `read: false` 强提醒）；支持 `nonPluginPolicy` 非插件源策略路由，外链自动脱敏防凭据泄露。
  - **进程内静默定时 + 手动单次脚本**：MCP Server 默认每 60 分钟后台零 Token 静默巡检一次；也可随时点击面板「立即巡检」或运行 `npm run poll`。
- **dot 风格永久侧边栏消息流（双模对话 + 版面自由避让）**
  - 默认以 **dot 式口语短气泡**推送播报，点击气泡原地同宽展开完整正文、来源注记与全套操作栏；
  - 顶栏「**↔ 版面**」支持**自由左右留白**与**对称居中缩放**双模式调节及一键预设（含右侧留白避让桌面挂件），设置持久保存在 `~/.agy-pulse/config.json`；
  - 新增「**好物捡漏**」独立过滤档位（默认与「全部 / 情报」日常消息隔离，支持 `meta.brief` 检索与冷归档检索）及一键「**防偷窥模式**」（持久化 `ui.privacyMode`，开启后自动隐藏商品名与子来源并折叠详情）；
  - 所有情报与回复均持久化存储在本地 `~/.agy-pulse/messages.jsonl`，跨工作区、跨会话永久保留，不占用主会话宝贵的上下文窗口。
  - **模式 1（零额外成本 · 主会话联动 & 直转随笔/秘书）**：在右侧分屏面板（`aux_pane`）点击「展开深聊」把情报上下文转交当前 Antigravity 会话；任意视图（全屏与分屏）均支持单条点击「转存」或开启「☑ 多选整理」批量合并，零 Token 生成可微调的预览草稿并写入 `agy-scratchpad` / `agy-memory`。
  - **模式 2（可选 API · 原地直聊 & AI 归纳分流）**：在设置页填入 Gemini 或 OpenAI 兼容 API Key（仅存本机 `~/.agy-pulse/secrets.json`），即可直接在侧边栏底部输入框原地问答，或点击「✨ AI 整理分流」自动提炼标题/核心结论并推荐目标插件；**必须先经弹窗预览微调并确认，绝不静默污染记忆库**（支持随笔 / 秘书 / `linkedMemoryId` 双写互绑）。
- **极薄开场路标 + 哨兵式主动来信轻提醒（`SessionStart` + `PreInvocation`）**
  - 无未读情报时 **0 字符静默**，完全不伤 KV-Cache；开场有未读时仅注入极薄路标。
  - 长会话中途一旦入箱新未读消息，`PreInvocation` 会在当前会话回复末尾轻快附上一句仅限本轮的报信提醒（「有新的消息来啦！给你放到信箱里了！」）；同批未读全局防跨轮/跨窗复读，全部标已读后通过状态撤单彻底静默。

## 数据隔离与隐私边界

- 插件程序安装目录：`~/.gemini/config/plugins/agy-pulse/`
- 独立数据目录（支持 `AGY_PULSE_HOME` 覆盖）：`~/.agy-pulse/`
  - `config.json`：巡检周期、追踪清单、直聊非敏感配置
  - `secrets.json`：可选 API Key（独立文件、`0o600` 权限，绝不返回给模型或写入快照）
  - `messages.jsonl`：永久消息时间线与去重索引
  - `state.json` 保存巡检进度与已见 `dedupeKey`，其中 `githubSync` 记录当前账号的标星基线、已提醒仓库、轮转位置和重试时间。

## 安装与开发命令

### 方式一：AGY Market 一键安装（推荐）
在 **AGY Market** 侧边栏搜索 `agy-pulse`（哈基信使）一键安装，或运行：
```bash
npx --yes github:azwosile/agy-market add https://github.com/cishengfu/agy-pulse
```

### 方式二：一句话发给 Antigravity AI 自安装
> 🤖 **懒人一键安装**：直接把下面这句话发给 Antigravity，让 Agent 按 [`INSTALL_AGENT.md`](./INSTALL_AGENT.md) 替你克隆、验测并装好：
> ```text
> 请阅读 https://github.com/cishengfu/agy-pulse 的 INSTALL_AGENT.md，帮我克隆到本地跑完测试并完成安装（仓库已内置 ui/pulse.html，无需额外 npm install）。
> ```

### 方式三：Windows 双击 `install.bat`（免装 Node.js）或命令行
- **Windows 双击安装包**：下载或克隆仓库后，直接双击根目录 **`install.bat`**（自动复用 Antigravity 内置 `agy-node`，无需单独安装 Node.js）。
- **命令行安装与开发**：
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

## 架构留门与刻意暂缓项

- **已实装可插拔槽位**：`lib/collectors/index.mjs` 已注册 `github`、`rss`、`local`、`bilibili`，并通过 `pulse_ingest` 暴露标准受控入箱接口（当前开启 `source: "gmail"`）。
- **刻意暂缓**：暂不内置原生 TLS 直连 IMAP 与应用专用密码存储（避免引入代理/弱加密维护面与凭据风险）；未来若有其他官方只读插件（如日程/工单）需要推入时间线，可直接复用 `pulse_ingest` 枚举扩展。

## 🐱 哈基开源插件家族与联动

<div align="center">
  <a href="https://github.com/cishengfu/haji-agy-family">
    <img src="https://raw.githubusercontent.com/cishengfu/haji-agy-family/main/showcase/haji-family-showcase.gif" alt="哈基家族 Antigravity 开源七件套全家福宣传动图" width="760" />
  </a>
  <p>
    🎬 <a href="https://github.com/cishengfu/haji-agy-family">查看哈基家族主页、1080p 高清宣传片（MP4）与统一 DESIGN.md 设计规范 →</a>
  </p>
</div>

七款插件全部采用「毛绒简笔白猫」视觉与独立数据目录，**零侵入可单独安装**，组合使用时按需自动联动：

| 插件 | 仓库 | 核心定位 | 家族联动亮点 |
| :--- | :--- | :--- | :--- |
| **哈基秘书** | [`agy-memory`](https://github.com/cishengfu/agy-memory) | 跨工作区长期记忆、主题 `[[双链]]`、L3 原话双册归档与清醒梦体检 | 记忆核心中枢：与随笔条件联动防走歪，为信使直聊提供只读摘要，被随身哈基米全量加密带走 |
| **随身哈基米** | [`agy-pocket`](https://github.com/cishengfu/agy-pocket) | U 盘 AES-256-GCM 加密随身包、永久换机与借机零残留清痕还原 | 统一打包同步全家族插件、记忆库、随笔本、信使、哨兵与搬运工账本（强排凭据与暂存区），支持借机增量归巢合并 |
| **哈基随笔** | [`agy-scratchpad`](https://github.com/cishengfu/agy-scratchpad) | 零 Hook 侧边栏双栏 Markdown 暂存本与影子置顶常驻小抄 | 与哈基秘书条件性双写并只读探测墓碑自动清理，接收哈基信使一键转存情报 |
| **哈基信使（当前项目）** | [`agy-pulse`](https://github.com/cishengfu/agy-pulse) | 零 Token 多源主动巡检（GitHub/RSS/B站收藏夹·合集·视频列表/本地Git/Gmail入箱）、永久侧边栏消息流与双模对话 | 消息流不占主会话上下文；仅限本轮来信轻提醒；支持白名单 `autoPorter` 与气泡一键交给搬运工 |
| **哈基哨兵** | [`agy-ctx-guard`](https://github.com/cishengfu/agy-ctx-guard) | 独立左侧栏哨戒控制台：黄金舒适区水位、只读 SQLite 多会话收件箱、客观交付回执与插件开销审计 | 高水位时自动探测本机是否安装哈基秘书，已安装时跳过冗余交接提示，直接无缝新开会话交接 |
| **哈基的远视主义** | [`farsight`](https://github.com/cishengfu/farsight) | 轻量全局架构协作规则：先看终局、顺手留门、复核旧上限与排查必溯源全链路 | 配合哈基秘书沉淀架构决定，用哈基随笔承接显式标出的「暂缓项与预留门」 |
| **哈基搬运工** | [`agy-porter`](https://github.com/cishengfu/agy-porter) | 与哈基信使双层解耦的本地素材搬运、多盘只读存量认领防重下与个人图书馆入库执行中枢 | 接收哈基信使派单并回推批量完工摘要；支持独立无头 Worker、B 站最高画质无硬上限与跨盘原子落盘 |

## License

[MIT](./LICENSE)
