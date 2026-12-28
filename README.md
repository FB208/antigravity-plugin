# Antigravity Effort & Model Switcher

通过 Chrome DevTools Protocol (CDP) 向 Antigravity 桌面端注入扩展能力（支持 **Windows** 与 **macOS**），不模拟鼠标点击、不弹菜单，直接调用前端内部状态：

- **切换思考强度**（`Low ↔ Medium ↔ High ↔ Extra High`）
  - Windows：`Ctrl + ← / →`
  - macOS：`⌘ + ⌥ + ← / →`（`Cmd + Option + 左右方向键`）
- **切换模型**（按菜单顺序循环，自动跳过 `Orchestrator` 并保留当前思考强度）
  - Windows：`Ctrl + ↑ / ↓`
  - macOS：`⌘ + ⌥ + ↑ / ↓`（`Cmd + Option + 上下方向键`）
- **防闪屏竞态保护**：按键时按钮图标与文字 **0ms 实时预览**，停手 `1s` 后（或中途按回车/点击时立即）只向后台提交 **1 次**状态写入，避免快速连按触发 Antigravity 状态文件并发读写竞态。
- **热缓存空闲自动压缩**：后台监控所有未归档的活跃对话，当上下文占用 ≥ `50%`、处于空闲状态且未活动时长达到 `4:30`（且严格在 `5:00` 热缓存窗口内）时，静默发送原生 `/compact` 命令趁热压缩上下文（不碰历史老对话）。
- **对话右键关注与点击跳转**：在左侧对话列表右键菜单中新增 `关注 / 取消关注`，已关注的对话置顶常驻监控列表（重启软件后自动恢复并在后台订阅上下文占比，归档或删除时自动移出，支持手动移出），点击监控列表中的任意对话可直接无刷新切换过去。
- **右侧独占插件侧栏**：点击标题栏插件图标在窗口最右侧展开/收起独立侧栏，自动挤压主区域布局、不遮挡内容和内置浏览器，支持左边框拖拽调宽。所有开关、阈值、关注列表及侧栏状态持久化保存到 `~/.gemini/antigravity/agy-plugin-data.json`。

## 使用方式

### Windows

1. **创建快捷方式**：双击运行 [create-shortcut.bat](create-shortcut.bat)，自动在**开始菜单**和**桌面**创建 `Antigravity (Plugin)` 快捷方式。
2. **一键无感启动**：直接通过快捷方式或双击 [launch-antigravity.vbs](launch-antigravity.vbs) 启动。

### macOS

1. **创建原生 App 启动器（推荐）**：在仓库目录下执行一次：
   ```bash
   bash create-mac-app.sh
   ```
   会在 `/Applications`（或 `~/Applications`）生成 `Antigravity (Plugin).app`（自动复用 Antigravity 官方图标、无终端黑框），可直接通过 Spotlight 搜索启动或拖入程序坞（Dock）。
2. **命令行一键启动**：也可直接运行：
   ```bash
   bash launch-antigravity.sh
   ```

> 注意：一键启动会自动以 `--remote-debugging-port=9222` 拉起 Antigravity，并在软件完全退出后自动结束后台守护进程（单实例互斥）。启动前请先彻底退出未带调试端口参数的 Antigravity 进程（macOS 请 `⌘Q` 完全退出）。

### 手动运行（调试用）
```bash
node antigravity-effort-plugin.mjs
```

## 环境要求
- Windows 或 macOS
- Node.js >= 18（内置 `fetch` 与 `WebSocket`，零第三方依赖）
