# Siran 的桌面端重启入口（siran-dsh-desktop-restart）

为 DeepSeek Harness 桌面端的两个原生位置加上重启命令：

- **系统托盘**：右键菜单依次为“打开 DeepSeek Harness / 重启 DeepSeek Harness / 退出 DeepSeek Harness”。
- **左上角“应用”菜单**：在“退出”上方增加“重启”。

点击后会**完整退出并重新启动** DeepSeek Harness，不是刷新页面或热重载。空闲时直接重启；如果有正在运行的任务或已启用的定时任务，会先弹出确认框，沿用应用自带的退出提示文案。菜单文字跟随应用语言设置，中文界面显示“重启 DeepSeek Harness”和“重启”，英文界面显示“Restart DeepSeek Harness”和“Restart”。

## 实际效果

以下截图来自 DSH Desktop `0.3.0-rc.2` 的实测：

| “应用”菜单 | 系统托盘 | 有任务时的确认框 |
|---|---|---|
| ![应用菜单中的重启项](docs/screenshots/app-menu.png) | ![托盘菜单中的重启 DeepSeek Harness](docs/screenshots/tray-menu.png) | ![重启确认框](docs/screenshots/restart-confirm.png) |

## 为什么需要给桌面壳打补丁

“应用”菜单和系统托盘都由 Electron 主进程创建，写在桌面安装目录的 `resources/app.asar` 里的 `lib/main.js`；DSH 插件运行在 Host 子进程，官方没有提供托盘、原生菜单或重启的扩展接口。因此本插件在 Host 启动约 1.5 秒后，用一个独立子进程读取桌面壳并做最小的原地补丁：

- 只在 `lib/main.js` 中插入重启函数、菜单项和托盘回调。
- **等长改写**：多出的字节从 `//#region` / `//#endregion` 注释行腾出，不足部分补尾随空格，所以归档内其他文件的偏移完全不变。
- 同步更新 `app.asar` 目录中 `lib/main.js` 的 SHA-256 完整性摘要。
- 写前把原始 `lib/main.js` 按摘要备份到 `~/.dsh/siran-dsh-desktop-restart/backups/`，写前做语法检查，写后回读校验；校验失败会写回原字节。
- 写入使用锁文件串行化；已经打过补丁时不做任何写入；不认识的壳版本或其它补丁的痕迹会被跳过并写入日志，绝不强行修改。

插件会在每次 Host 启动时执行一次检查。桌面端升级覆盖 `app.asar` 后，下次启动会自动重新打补丁，再重启一次即可看到命令。升级后若壳结构变化，补丁会安全跳过，不会破坏安装。

## 安装与启用

项目主页：<https://github.com/SiranC0913/siran-dsh-desktop-restart>

桌面端 profile 由 Electron 管理。可在 DSH 的插件管理器中添加 `github:SiranC0913/siran-dsh-desktop-restart`，或用“从本地目录安装”选择克隆后的本目录（含 `package.json` 的目录）。插件清单声明支持当前运行版本所在的 `^0.3.0-rc.2` 范围。

1. 安装后，插件在 Host 启动时自动给桌面壳打补丁。
2. **完全退出并重新打开**一次 DeepSeek Harness，托盘和“应用”菜单中才会出现新命令（主进程只在启动时读取 `main.js`）。
3. 卸载前建议先运行 `node lib/patcher.mjs restore` 还原菜单，再在插件管理器里移除插件并重启。

也可以在仓库根目录手动操作（任何 Node.js ≥ 20）：

```text
node lib/patcher.mjs status
node lib/patcher.mjs apply --dry-run
node lib/patcher.mjs apply
node lib/patcher.mjs restore
```

`status` 只读报告壳状态、完整性和是否可恢复；`apply --dry-run` 完整验证补丁、语法与长度但不写入。可以加 `--json` 获取单行 JSON。用 `--asar <路径>` 指定其它 `app.asar`。

## 文件与状态

状态目录默认为 `~/.dsh/siran-dsh-desktop-restart`，可用环境变量 `DSH_DESKTOP_RESTART_HOME` 覆盖。从旧名 `dsh-desktop-restart` 升级时，原状态目录（包括已保存的桌面壳备份）会在首次运行时自动迁移：

- `backups/<sha256>.js` 与同名 `.json`：每个原始桌面壳一份不可变备份（保留最近 5 份）。
- `status.json` 与 `patcher.log`：插件最近一次自动检查的结果与历史。
- `patcher.lock`：跨进程写入锁。

可用 `DSH_DESKTOP_APP_ASAR` 指定目标归档，用 `DSH_DESKTOP_RESTART_DELAY_MS` 调整启动后自动应用的延迟毫秒数。

## 限制与说明

- 仅支持安装版 Windows 桌面端和其当前壳结构（开发验证版本 DSH `0.3.0-rc.2`）。`dsh web`、headless、macOS 或 Linux 上会跳过；Windows 的“应用”菜单由自定义标题栏按钮提供，macOS 的菜单布局不同。
- 首次补丁需要重启一次才生效；每次桌面端更新覆盖 `app.asar` 后也需要多一次启动。
- 与其它直接修改 `app.asar` 的工具可能冲突；检测到非官方结构时不会写入。请在卸载或更换其它壳补丁前先 `restore`。
- 不会修改系统注册表或启动项，不会联网，也不会改动会话数据。
- 恢复所需的原始字节备份保存在本机；若备份丢失，重新安装或升级官方桌面端即可恢复原始壳。

## 验证

```text
npm test
```

自动化测试覆盖补丁、ASAR 完整性、幂等、未知结构拒绝、真实文件语法检查和恢复。

## 图标

插件图标使用 Lucide 图标库的 **RefreshCw**（`lucide-static` `1.91.0`）：保留官方路径，按插件规范适配到 36 px 画布并使用蓝色描边。Lucide 采用 ISC 许可，版权与许可声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

![插件管理器中的 RefreshCw 图标](docs/screenshots/plugin-icon.png)
