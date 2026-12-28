# 系统改动说明（SYSTEM CHANGES）

Seitti 是便携式桌面应用：不写系统注册表、不安装 Windows 服务、不创建开机启动项，也不会主动请求管理员权限。当前版本对系统和本机文件的改动都可以手动撤销。

## 本地文件

| 路径 | 何时创建 / 用途 | 如何移除 |
| --- | --- | --- |
| `<exe_dir>\workspace\` | 默认工作区。存放 `opensilk.sqlite`（任务、采集结果、设置、历史等）、`cache\`（WebView2 数据目录）、`workflows\`、导出文件与检查点等。可用 `CC_SCRAPY_WORKSPACE` 指向其他目录。 | 关闭程序后删除该目录（或仅删除不再需要的工作区） |
| `<exe_dir>\update\` | 软件内更新下载与解压的临时目录；安装完成或下载失败时会自动清理。 | 关闭程序后可直接删除 |
| `<exe_dir>\opensilk-updater.exe` | 软件内更新时从更新包复制到程序目录的独立更新器（发布包内也包含此文件）。 | 随程序目录一起删除 |
| `%TEMP%\seitti-updater.log` | 更新器等待旧进程、替换文件、启动新版本的日志。 | 可随时删除 |
| `<exe_dir>\workspace\cache\` | WebView2 浏览器数据与缓存（窗口创建时通过 `data_directory` 指定到工作区 `cache`）。 | 随工作区或单独删除 |
| `<workspace>\opensilk.sqlite` 的 `app_settings` 表 `app_update_v1` 行 | 更新偏好：`autoCheck`、`checkPreview`、`lastCheckUnix`。 | 删除该行或删除工作区 |
| Windows 凭据管理器中的相关条目 | 配置模型/服务凭据时通过系统 `keyring` 保存，不落库为明文。 | 在应用内清除凭据，或打开“Windows 凭据管理器”删除对应条目 |
| `<app_data>\runtime-environments\`（可选） | 使用“运行环境”功能按需安装的隔离 Python/Playwright/Camoucat 运行时（见 [`OSS_LICENSES.md`](OSS_LICENSES.md) 第 5 节）。 | 在应用内移除对应运行环境，或手动删除该目录 |

> 说明：默认工作区位于程序所在目录（`<exe_dir>\workspace`）；若设置了 `CC_SCRAPY_WORKSPACE`，工作区文件会写入该变量指定的目录。程序运行时对 Chrome 策略注册表仅做只读检测（用于判断调试/自动化环境是否可用），不会写入注册表。

## 网络访问

程序不会在未触发的情况下上传采集数据，也没有遥测。可能发生的联网行为如下：

| 用途 | 目标 | 触发条件 |
| --- | --- | --- |
| 检查软件更新 / 下载安装包 | `raw.githubusercontent.com`、`github.com` | 启动时自动检查（默认开启，可在“关于 → 更新设置”关闭）或手动点击“检查更新”；下载仅在点击“下载并安装”后发生 |
| 采集目标站点 | 用户配置的 URL / 资源地址 | 用户运行任务、预览或在内嵌浏览器中访问页面时 |
| AI 模型与 CLI 提供商 | 用户配置的模型服务端点 | 用户使用 AI Agent / 调试或刷新模型列表时 |
| 通知渠道 | 用户配置的 SMTP / Webhook 地址 | 用户启用通知并触发通知事件时 |
| 代理池接口 | 用户配置的代理提取 API | 用户启用动态代理并刷新代理时 |
| 局域网远程控制 | 本机局域网地址 | 仅当用户手动启用“移动端/局域网控制”服务时 |
| 可选运行环境安装 | 对应运行时/浏览器的官方下载源 | 用户在运行环境界面主动安装时 |

## 卸载

1. 彻底退出 Seitti（包括托盘图标右键“彻底退出”）。
2. 删除程序目录；如果其中 `workspace\` 保存了需要的数据，请先备份。
3. 删除 `%TEMP%\seitti-updater.log`。
4. 按需在 Windows 凭据管理器中删除已保存的模型/服务凭据。

以上操作不会留下注册表项、系统服务或开机启动项。