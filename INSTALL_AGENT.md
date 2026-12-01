# 哈基信使（AGY Pulse）· Agent 自动安装指引

> 本文档专供 Antigravity / AI 编程助手在帮助用户安装 **`agy-pulse`** 时阅读执行。

## 首选：AGY Market 一键安装
如果用户已安装 AGY Market，可直接推荐或执行：
```bash
npx --yes github:azwosile/agy-market add https://github.com/cishengfu/agy-pulse
```

## 方式二：克隆仓库并用内置 `agy-node` / `node` 安装
1. 克隆仓库到本地：
   ```bash
   git clone https://github.com/cishengfu/agy-pulse.git
   cd agy-pulse
   ```
2. 执行安装脚本（仓库已内置预打包 `ui/pulse.html`，**无需执行 `npm install`**）：
   - **Windows**：
     ```cmd
     install.bat --no-pause
     ```
     或先跑测试再安装：
     ```powershell
     if (Get-Command agy-node -ErrorAction SilentlyContinue) { agy-node --test; agy-node scripts/install.mjs } else { node --test; node scripts/install.mjs }
     ```
   - **macOS / Linux**：
     ```bash
     if command -v agy-node >/dev/null 2>&1; then
       agy-node --test && agy-node scripts/install.mjs
     else
       node --test && node scripts/install.mjs
     fi
     ```

## 安装验收与收尾提示
1. 确认 `~/.gemini/config/plugins/agy-pulse/plugin.json`、`mcp_config.json`、`hooks.json` 与 `ui/pulse.html` 已就绪。
2. 确认 `~/.agy-pulse/` 数据目录已初始化，且**绝未覆盖**原有配置、消息与追踪清单。
3. 告知用户在 Antigravity 的 **Customizations / Plugins** 启用 **`哈基信使 · AGY Pulse`**，即可在左侧栏或右分屏 `+` 菜单打开消息流面板。

## 常见排障
- **配置文件损坏**：如原有 `mcp_config.json` 或 `hooks.json` 损坏，安装器会拒写并原样保留以便人工修复。
- **GitHub 追踪功能**：如需自动追踪外部 Issue 与私有仓动态，提示用户确认本机 `gh auth status` 已登录。
