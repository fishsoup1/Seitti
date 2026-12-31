# 常见问题（FAQ）

## 许可与使用

### AGPL-3.0 会影响我日常使用 Seitti 吗？

不会。仅在本地使用、在公司内部使用或修改后自用，都不产生额外义务。AGPL-3.0 的义务主要在**分发修改版**，或**把修改版作为网络服务提供给他人使用**时触发：需要按协议提供对应源码并保留版权与许可声明。以上为通俗说明，不构成法律意见；完整条款以根目录 [`LICENSE`](../LICENSE) 为准。

### 可以修改并分发 Seitti 吗？

可以，但请遵守 AGPL-3.0：保留版权与许可声明、标明修改、随分发提供对应源码，并按 [`TRADEMARK.md`](../TRADEMARK.md) 使用自己的名称与标识，不要暗示是官方版本。

### 为什么仓库里还保留旧协议的链接？

此前发布版本已经授予的权利不撤回，历史授权文本仍可通过链接查看；当前版本及后续版本使用 AGPL-3.0。详见 [`NOTICE`](../NOTICE)。

## 下载与安装

### 应该从哪里下载？

只通过 [GitHub Releases](https://github.com/fishsoup1/Seitti/releases/latest) 获取发布包。当前提供 Windows 10/11 x64 便携压缩包 `Seitti-v<version>-x64.zip`，解压后直接运行 `opensilk.exe`，不需要安装器，也不需要管理员权限。其他站点标称的“Seitti 下载”均非官方发布。

### 为什么 Windows SmartScreen 或杀毒软件会提示？

发布用的 `opensilk.exe` 目前没有代码签名证书，新出现的未签名程序通常没有 SmartScreen 信誉。每个 GitHub Release 的说明里都附有压缩包的 SHA-256；请核对后再运行。杀毒软件误报时，可将程序加入信任后重试。

### 如何校验下载的压缩包？

```powershell
Get-FileHash .\Seitti-v0.2.12-x64.zip -Algorithm SHA256
```

把结果与 GitHub Release 说明或 `version.json` 中的 `hash` 对比。软件内更新的下载阶段也会边下载边计算 SHA-256，不一致会直接中止安装。

### 怎么卸载？

Seitti 是便携应用：关闭程序后删除程序目录即可。若同时删除程序目录下的 `workspace\` 目录，本地任务、采集结果与设置会一并清除；`%TEMP%\seitti-updater.log` 也可随时删除。详见 [`SYSTEM_CHANGES.md`](SYSTEM_CHANGES.md)。

## 软件内更新

### 如何检查更新？

打开“系统设置 → 关于 → 软件内更新”，点击“检查更新”。默认开启自动检查：启动时检查一次，之后每小时轮询但每 24 小时最多请求一次 feed。可在同一页面关闭自动检查，或打开“接收预览版更新”切换到 `dev` 预览通道。

### 更新是怎么验证和安装的？

- 稳定通道读取 `https://raw.githubusercontent.com/fishsoup1/Seitti/main/version.json`，预览通道读取 `dev` 分支同名文件；404 视为暂无更新。
- 清单包含版本号、tag、下载地址与 SHA-256；下载地址必须为 https（本地回环地址仅用于测试），哈希必须是 64 位十六进制。
- 下载到 `<exe_dir>\update\update.zip` 时同步校验 SHA-256，解压只接受 store/deflate 条目并拒绝路径穿越、符号链接、重复条目、ZIP64 等。
- 校验 `opensilk.exe` 与 `opensilk-updater.exe` 后启动独立更新器，主程序退出；更新器等待旧进程退出、替换文件、删除暂存目录并重启程序。日志位于 `%TEMP%\seitti-updater.log`。

### 更新失败了怎么办？

下载或校验失败时界面会显示错误并保留“重试”按钮，暂存文件会被清理。若更新器启动或替换文件失败，可查看 `%TEMP%\seitti-updater.log`，也可以回到 Release 页面手动下载最新便携包覆盖。

## 数据与隐私

### 数据保存在哪里？

默认保存在程序目录下的 `workspace\`（可用环境变量 `CC_SCRAPY_WORKSPACE` 指定其他目录），核心数据都在 `opensilk.sqlite` 中；WebView2 缓存位于 `workspace\cache\`。备份或迁移时复制整个工作区目录即可。

### 需要安装 Python 吗？

桌面主程序是单个 exe，但 Scrapy 静态采集、Playwright 动态采集和部分导出功能需要本地 Python 3.12 运行时（`.venv`）。可用 `CC_SCRAPY_PYTHON` 指定 `python.exe` 绝对路径；具体依赖见 [`engines/playwright/python/requirements-runtime.txt`](../engines/playwright/python/requirements-runtime.txt)。

### Seitti 会收集或上传我的数据吗？

不会。项目没有遥测、账号系统或项目方服务器，采集结果保存在本地工作区。程序只在你配置或触发时访问网络：目标站点、GitHub 更新源、你配置的模型服务/通知渠道/代理接口，以及手动启用的局域网远程控制服务。完整清单见 [`SYSTEM_CHANGES.md`](SYSTEM_CHANGES.md#网络访问)。