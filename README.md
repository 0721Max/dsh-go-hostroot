# local-hostroot · 真 Root 控制台

给 dsh-go 用的宿主 Root 插件：只靠 root 管理器（KernelSU / APatch / Magisk）给 App 的授权，不需要额外模块、不需要 ADB。

## 它怎么工作

1. 插件清单声明 `dshGo.capabilities: ["host-root"]`，dsh-go App 的 RootAccessGate 因此解锁 Root 基建。
2. 面板里的「授权 Root」是 App 原生的 `hostRoot` 效果：App 自己调用 `su`（管理器里已给 dsh-go 授权时自动通过），连接宿主 uid 0 守护进程，并启动 Root 桥。
3. 插件读取 App 写进容器的 `/var/lib/dsh-app/root/bridge.json`，通过抽象 socket 调用 `root.exec` / `root.fs.*`。
4. 插件把四个工具注册给模型：`root_exec`、`root_status`、`root_read`、`root_write`，并注入一段系统提示说明用法。
5. 额外注册一个 stdio MCP 服务 `hostroot`，供 Claude / Codex 等外部 Agent 后端复用同样的 Root 工具。

## 使用

1. 在 KernelSU / APatch / Magisk 里给 dsh-go 授权 root。
2. 打开 dsh-go 的「真 Root 控制台」面板（对话详情 → 插件，或输入框上方的胶囊），点一次「授权 Root」。
3. 之后模型直接调用 `root_exec` 等工具即可；是否每次弹确认由 App 的 Root 策略决定，可在「Root 设置」里改成限时会话或仅写入询问。
4. 真 root 验证：让模型执行 `root_exec` 的 `ls /data/adb` 或 `id`；普通 bash 的 uid 0 是 proot 的假 root。

## 面板

- 状态指标：Root 状态、授权策略、会话剩余时间。
- 命令表单：输入命令与超时，直接以真 root 执行并显示退出码、耗时、截断/超时标记。
- 快捷命令：`id`、`ls -la /data/adb`、`getenforce`、清空。
- 状态页：Root 桥、内核、活跃终端、最近刷新。
- 审计页：App 记录的最近 Root 调用。
- 用法页：三步说明。

## 安装位置

- 插件目录：`~/.dsh/dsh-go/plugins/local-hostroot`
- profile：`dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-hostroot`
- 改 `lib/` 后需要在 App 的「引擎」页重启引擎。

## 文件

- `lib/index.js`：面板、模型工具、系统提示、MCP 注册
- `lib/root-bridge.js`：App Root 桥客户端（握手、调用、取消、超时）
- `mcp/server.mjs`：给外部后端用的 stdio MCP 服务
- `package.json` / `cordis.patch.yml`：dsh-go 清单与 Cordis 组合
