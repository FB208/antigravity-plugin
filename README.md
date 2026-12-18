# Antigravity Effort & Model Switcher

通过 Chrome DevTools Protocol (CDP) 向 Antigravity 桌面端注入纯键盘快捷键，不模拟鼠标点击、不弹菜单，直接调用前端内部状态完成切换：

- `Ctrl + Tab`：循环切换当前模型的**思考强度**（如 `Low → Medium → High → Extra High`）
- `Shift + Tab`：按菜单顺序循环切换**模型**，并尽量保留当前思考强度

## 使用方式

### 1. 创建快捷方式
双击运行 [create-shortcut.bat](create-shortcut.bat)，自动在**开始菜单**和**桌面**创建 `Antigravity (Plugin)` 快捷方式。

### 2. 一键无感启动（推荐）
直接通过刚创建的快捷方式，或双击 [launch-antigravity.vbs](launch-antigravity.vbs) 启动：
- 自动以 `--remote-debugging-port=9222` 启动 Antigravity
- 无黑框后台运行注入插件（单实例互斥，重复启动不会多开守护进程）
- Antigravity 完全退出后自动结束后台脚本

> 注意：启动前请先彻底退出未带调试端口参数的 Antigravity 进程。

### 手动运行（调试用）
```powershell
node antigravity-effort-plugin.mjs
```

## 环境要求
- Windows + Node.js >= 18（内置 `fetch` 与 `WebSocket`，零第三方依赖）
