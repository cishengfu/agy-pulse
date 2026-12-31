# Changelog

All notable changes to `agy-pulse` (哈基信使 · AGY Pulse) are documented in this file.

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
