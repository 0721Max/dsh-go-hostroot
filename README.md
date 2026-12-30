# local-hostroot · 真 Root 控制台

给 dsh-go 用的宿主 Root 插件：只靠 root 管理器（KernelSU / APatch / Magisk）给 App 的授权，不需要额外模块、不需要 ADB。

## 它怎么工作

1. 插件清单声明 `dshGo.capabilities: ["host-root"]`，dsh-go App 的 RootAccessGate 因此解锁 Root 基建。
2. 面板里的「授权 Root」是 App 原生的 `hostRoot` 效果：App 自己调用 `su`（管理器里已给 dsh-go 授权时自动通过），连接宿主 uid 0 守护进程，并启动 Root 桥。
3. 插件读取 App 写进容器的 `/var/lib/dsh-app/root/bridge.json`，通过抽象 socket 调用 `root.exec` / `root.fs.*`。
4. 插件把四个工具注册给模型：`root_exec`、`root_status`、`root_read`、`root_write`，并注入一段系统提示说明用法。

## 使用

1. 在 KernelSU / APatch / Magisk 里给 dsh-go 授权 root。
2. 打开 dsh-go 的「真 Root 控制台」面板（对话详情 → 插件，或输入框上方的胶囊），点一次「授权 Root」。
3. 之后模型直接调用 `root_exec` 等工具即可；是否每次弹确认由 App 的 Root 策略决定，可在「Root 设置」里改成限时会话或仅写入询问。
4. 真 root 验证：让模型执行 `root_exec` 的 `ls /data/adb` 或 `id`；普通 bash 的 uid 0 是 proot 的假 root。

## 模型自动审查

每次 `root_exec` / `root_write`（以及敏感路径的 `root_read`）执行前，插件先用当前会话的 provider / model 做一次安全审查：

- 审查结果包含 `decision`（allow / deny）、`risk`（low / medium / high）、`reason`（为什么通过或拒绝）、`categories` 和 `keywords`。
- 通过：直接执行。
- 拒绝：返回 App 的审批弹窗（`ask` 决定），弹窗里显示风险、类别、关键词和原因，由用户选择「允许这一次」或「拒绝」。
- 模型不可用或输出无法解析：fail-closed，按未放行处理，交给用户确认。
- 面板「审查」页签显示最近一次审查：命令 / 代码用富文本高亮关键词，下面列出关键词、风险、类别和原因。
- 面板里手动输入的命令也会先审查；未放行时停在「待确认」，由「允许这一次 / 拒绝」按钮处理。

关键词高亮是确定性的（`rm -rf`、`dd of=/dev/`、`mkfs`、`/data/adb`、`/system`、`chmod`、`pm install`、`curl`、`| sh`、`SELinux` 等），模型输出只作为补充，不改变高亮规则。

审查模型和官方「自动审查」权限模式使用的是同一套 `ctx.llm.stream` 路由，不需要额外配置密钥。如果同时开启官方「自动审查」模式，同一次 Root 调用可能被审两次；只保留一个即可。

拒绝时插件会直接调用 App 原生审批弹窗：如果会话审批策略是 `never`（自动放行、不弹窗），插件会临时切到 `ask` 让弹窗出现，结束后恢复原策略。弹窗里选「允许这一次」才会执行，选「拒绝」则不会执行。

## AI 通过后为什么还会弹 Root 确认？

AI 审查通过后，插件的 `tools/pre-execute` 钩子直接放行，不再自己弹窗。但 App 的 Root 桥还有一层自己的确认策略（面板「Root 状态」里显示为 `policy`）：

- `askEveryTime`：每次 `root.exec` 都弹 Root 确认。
- `askForWrites`：写入时弹。
- `timedSession`：限时会话内不弹，到期后再确认。

插件不能修改 App 的 Root 策略（App 原生安全设计，Root 桥不接受策略变更）。在面板点「Root 设置」，把策略改成「限时会话」，之后 AI 审查通过就会直接执行；会话到期后再确认一次即可。

## AI 全权代理

所有 Root 操作只交给当前会话模型判断一次：

- **AI 通过**：直接执行，没有任何确认框。
- **AI 拒绝**：直接弹 App 原生确认窗，显示风险/类别、关键词和原因，由你选择「允许运行」或拒绝；选「允许运行」就执行。
- **弹窗不可用**（没有审批通道）：按拒绝处理，操作不执行；面板「审查」页签保留待办，可点「允许运行」补放行。
- **模型不可用或输出无法解析**：fail-closed，同样走弹窗。

面板里手动输入的命令也走同一套 AI 审查。

App 自己的 Root 策略（每次都确认 / 只确认写入和命令 / 限时会话）是 App 原生层，插件改不了；App 的限时会话本身最多 15 分钟（上限 60 分钟），到期自动恢复确认。

## 移除 App 的 15 分钟限制

App 的 Root 策略（每次都确认 / 只确认写入和命令 / 15 分钟内免确认）是 App 原生层，插件改不了。插件的做法是：**授权后拉起一个常驻 Root 通道**，之后所有 `root_exec` / `root_read` / `root_write` 都走它，不再经过 App 的限时会话。

- 首次建立需要一次 App 批准的 `root.exec`（App 当前策略是「每次都确认」时会弹一次确认；选「15 分钟内免确认」时窗口内无弹窗）。
- 面板「状态」页签有「建立常驻通道」按钮，点一下并在 App 弹窗里允许即可。
- 通道只监听 `127.0.0.1`，用一次性随机 token 鉴权，token 只在内存里。
- 通道随引擎退出：`/tmp/dsh-web.pid` 变化或插件卸载时自动关闭；重启 dsh-go 后需要重新建立。
- 模型侧仍然只有四个工具，AI 审查和一次性审查令牌的强制校验不变。

## 安全边界

- 模型只暴露四个工具：`root_exec`、`root_status`、`root_read`、`root_write`。
- `root_exec` / `root_read` / `root_write` 的 `execute` 入口都会校验本次调用的审查令牌；没有经过插件的 `tools/pre-execute` 审查，或令牌过期、工具不匹配，直接抛错，不会执行。
- 不注册 MCP、不提供任何旁路工具；外部后端不能用这个插件绕过审查直接调用 Root 桥。
- 面板里的命令也先审查；未放行时停在待确认，必须由用户点「允许这一次」才执行。
- 审查模型不可用或输出无法解析时 fail-closed，按未放行处理。

## 面板

- 状态指标：Root 状态、授权策略、会话剩余时间。
- 命令表单：输入命令与超时，直接以真 root 执行并显示退出码、耗时、截断/超时标记。
- 快捷命令：`id`、`ls -la /data/adb`、`getenforce`、清空。
- 状态页：Root 桥、内核、活跃终端、最近刷新。
- 审查页：最近一次审查、关键词高亮、风险/类别/原因、待确认操作的允许/拒绝。
- 审计页：App 记录的最近 Root 调用。
- 用法页：使用说明。

## 安装位置

- 插件目录：`~/.dsh/dsh-go/plugins/local-hostroot`
- profile：`dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-hostroot`
- 改 `lib/` 后需要在 App 的「引擎」页重启引擎。

## 文件

- `lib/index.js`：面板、模型工具、系统提示、MCP 注册
- `lib/root-bridge.js`：App Root 桥客户端（握手、调用、取消、超时）
- `lib/review.js`：关键词扫描、审查提示词、模型输出解析、高亮 spans
- `package.json` / `cordis.patch.yml`：dsh-go 清单与 Cordis 组合
