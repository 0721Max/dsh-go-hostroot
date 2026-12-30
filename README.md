# local-hostroot · 真 Root 控制台（1.0.0 正式版）

给 dsh-go 用的宿主 Root 插件：只靠 root 管理器（KernelSU / APatch / Magisk）给 App 的授权，不需要额外模块、不需要 ADB。

## 特性

- 声明 `host-root`，dsh-go 的 RootAccessGate 因此解锁 Root 基建。
- 面板「授权 Root」走 App 原生 `hostRoot` 效果，由 App 调 `su` 并启动宿主 Root 桥。
- 模型只有四个工具：`root_exec`、`root_status`、`root_read`、`root_write`。
- **没有 AI 自动审查**：完全由用户手动确认。
- **没有 MCP、没有常驻通道**：插件内部没有旁路。
- 每次命令、写入、读取执行前必须经过手动确认：
  - App 的 Root 策略是「每次都确认」时，App 原生弹窗确认；
  - App 策略是「只确认写入和命令」时，写入/命令由 App 弹，读取由插件补一次确认；
  - App 策略是「限时会话」时，插件补一次手动确认；
  - App 不弹或无法弹时，插件通过引擎审批服务补一次手动确认。
- 工具执行前强制校验一次性确认令牌；没有经过确认的调用直接报错，不执行。

## 面板

- 顶部：Root 状态、App 确认策略、活跃终端三个指标。
- 提示条：当前状态与操作指引。
- 按钮：授权 Root、Root 终端、Root 设置、刷新。
- 「控制台」页签：命令表单、快捷命令、输出、退出码/耗时/截断/超时。
- 「状态」页签：Root 桥、App 策略、内核、活跃终端、最近刷新、最近命令；可复制诊断。
- 「审计」页签：App 记录的最近 Root 调用。
- 「说明」页签：使用与安全说明。

## 使用

1. 在 KernelSU / APatch / Magisk 里给 dsh-go 授权 root。
2. 在 App 的「引擎」页重启一次引擎加载插件。
3. 打开「真 Root 控制台」点「授权 Root」，App 会调用 su 并启动 Root 桥。
4. 模型调用 `root_exec` 等工具时，按上面的规则手动确认后才会执行。
5. 真 root 验证：`root_exec` 执行 `ls /data/adb` 或 `id`；普通 bash 的 uid 0 是 proot 的假 root。

## 安全说明

- 模型只暴露四个工具；没有 MCP、没有常驻 Root 通道。
- 工具 `execute` 强制要求本次调用的手动确认令牌，缺失/过期/工具不匹配直接拒绝。
- 插件不调用任何模型，不做自动放行。
- 模型仍有通用 bash 工具；为彻底避免它直接读 bridge.json 调 Root 桥，请把 App 的 Root 策略设为「每次都确认」——App 原生层会继续拦截。
- 审查模型不可用时不会自动放行：插件直接拒绝。

## 安装位置

- 插件目录：`~/.dsh/dsh-go/plugins/local-hostroot`
- profile：`dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-hostroot`
- 改 `lib/` 后需要在 App 的「引擎」页重启引擎。

## 文件

- `lib/index.js`：面板、四个工具、手动确认门禁、系统提示
- `lib/root-bridge.js`：App Root 桥客户端（握手、调用、取消、超时）
- `package.json` / `cordis.patch.yml`：dsh-go 清单与 Cordis 组合
