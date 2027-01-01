# Changelog

All notable changes to `agy-pulse` (哈基信使 · AGY Pulse) are documented in this file.

## [0.6.1] - 2027-01-02

### Fixed
- **B 站收藏夹三路分拣防 412 方案 C**：
  - 详情判定升级为三级匿名无 Cookie 回退（`L1 /x/web-interface/view/detail` → `L2 /x/web-interface/view` → `L3 /x/polymer/web-space/seasons_series_list`），遇 `412` / `-412` / `-352` / `429` / 超时单层冷却并受 `MAX_POLL_MS` / `MAX_DETAIL_MS` 预算控制，绝不覆盖基线或触发风暴。
  - 新增降级单期补检队列 `lib/triage-reconcile.mjs`：精确区分合法空预览与 L3 暂不可用（`previewPending: true`），保留 `triageDegraded: true` 待下轮或迟到 Porter 回执补确认（仅补 1 张确认卡片，绝不触碰既有老视频原件）。
  - 派单附带 16 位规范化路径 SHA-256 摘要 `pulseMailbox`，防止切换信箱后异信箱错领派单。
  - 修复轻索引 `triage-notes.jsonl` 将仅正文大小写不同的 BV 号误合并的问题（仅统一 `bv` 前缀）。
  - 经 Personal Audit v2.0 六项源码核验、红队裁决与真实 B 站 34 源只读巡检实测通过（0 告警、0 次 412、0 凭据泄露）。

## [0.6.0] - 2026-12-31

### Added
- GitHub 巡检合并已标星公开仓库、参与过的 Issue 和手动追更清单。默认追踪最多 100 个标星仓库，每轮最多检查 40 个仓库。`github.excludeRepos` 只影响标星追更。
- 「追踪清单」显示上次识别的账号、标星覆盖数和各项开关。只有完整读到标星列表后，才会在未标星外部仓库的新消息中附一次主页链接。插件不会代点 Star。

### Fixed
- 每轮 GitHub 巡检先核对登录账号。切换账号后重建标星基线和提醒记录，保留手动清单与历史消息。同一 Issue 的新评论和关闭动态分别去重。
- 未读提醒按当前未读消息收缩，超过 200 条时仍保留已提醒记录。
- 面板以 UTF-8 打包，模板和成品统一使用 LF。构建与成品测试分别检查 120 KiB 上限。

## [0.5.1] - 2026-12-31

### Added
- **B 站×搬运工入库成功自动静默已读联动（三连销账）**：
  - 新增通用配置开关 `collectors.bilibili.autoReadOnPorterSuccess`（默认 `true`，兼容旧配置无字段自动生效），支持在 `pulse_sources` / `pulse_ui_sources` / `pulse_ui_config` 及面板「追踪清单 → B 站雷达」一键切换。
  - 新增 `lib/porter-reconcile.mjs` 并经 `lib/store.mjs` 导出原子锁保护的 `reconcilePorterSuccessReadState` 与 `ingestPorterBatchResult`（`PORTER_RECEIPT_CONTRACT_VERSION = 2`）：
    - 搬运工全成功入库（`succeeded > 0`、`failed === 0`、`awaitingApproval === 0`，含备用盘溢流成功）时，新回执直标 `read: true` 静默留档；
    - 精准匹配对应 B 站源消息（`source === 'bilibili'`）自动标为 `read: true`（保留未读的首次 `series_upgrade` 提级确认卡片，且绝不误伤 GitHub/RSS/本地/复查/Gmail/好物捡漏或未开启自动搬运的普通收藏夹/送学消息）；
    - 自动追踪并销账历史旧失败回执（支持 `meta.failedItems` / `failedBvids` / `failedSourceMessageIds` / `failedDedupeKeys` 跨批次累计恢复，多失败项仅当全部恢复后才标 `read: true`；安全兼容历史单失败纯文本回执，杜绝宽松子串误伤）；
    - 混合批次、含失败或待审批项时，本次回执与未成功源消息严格保持 `read: false` 强提醒。
- **精准关联元数据透传**：
  - `lib/collectors/bilibili.mjs` 在普通追更与三路分拣生成的 B 站消息 `meta` 中统一补齐 `bvid`、`sourceUrl`、`dedupeKey`；
  - `lib/transfer.mjs` 向搬运工 `inbox/*.json` 派单时透传 `pulseMessageId`、`pulseDedupeKey`、`pulseSourceId`、`bvid`、`dedupeKey`、`sourceUrl`。

## [0.5.0] - 2026-12-28

### Added
- 新增 B 站公开收藏夹自动三路分拣引擎（`triageMode: "three_way"`，方案 1A 稳妥半自动提级）、纯文字轻索引账本 `triage-notes.jsonl`、外置可定制规则 `fav-triage-rules.json` 与 `upgrade_series` / `dismiss_candidate` 一键升级追更闭环。

## [0.4.6] - 2026-12-24

### Fixed
- B 站大合集默认携带 `sort_reverse=true` 拉取最新期，并在原生倒序合集下安全回查 `sort_reverse=false` 且防止手动调序合集误退回老期。

## [0.4.5] - 2026-12-23

### Added
- 新增「好物捡漏」独立过滤档位（与日常消息隔离）、`ui.privacyMode` 持久化防偷窥模式及 `meta.brief` 检索支持。

## [0.4.4] - 2026-12-16

### Added
- 支持 B 站旧版视频列表（`series`）、白名单 `autoPorter` 自动入队与气泡一键「交给搬运工」联动 `agy-porter`。
