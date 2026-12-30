// local-hostroot — dsh-go 的「真 Root 控制台」。
//
// 干净版：没有 AI 自动审查、没有 MCP、没有常驻通道。
// 模型只能通过 root_exec / root_status / root_read / root_write 四个工具操作 Root；
// 每次执行前必须经过手动确认（App 原生 Root 确认，或 App 不弹时由插件补一次确认）。
import fs from 'node:fs'
import os from 'node:os'
import { rootCall, readBridgeConfig, CONFIG_PATH } from './root-bridge.js'

export const name = 'local-hostroot'

const POLICY_TEXT = {
  askEveryTime: '每次都确认',
  askForWrites: '只确认写入和命令',
  timedSession: '限时会话',
}

const state = {
  connected: false,
  unlocked: false,
  authorized: false,
  bridgeEnabled: false,
  policy: '',
  sessionExpiresAt: null,
  activePty: 0,
  audit: [],
  error: '',
  checkedAt: 0,
  running: false,
  cmd: '',
  timeoutSec: 30,
  output: '',
  exitCode: null,
  durationMs: 0,
  truncated: false,
  timedOut: false,
  lastCmd: '',
}

const panelEmitters = new Set()
const stripEmitters = new Set()
const approvedCalls = new Map()
let approvalService = null
let pollTimer = null
let lastRefreshAt = 0
let lastRefreshPromise = null

function hhmmss(ms) {
  try {
    const d = new Date(ms)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
  } catch {
    return '—'
  }
}

function clampInt(value, lo, hi, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}

function clip(text, max) {
  const s = String(text ?? '')
  return s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s
}

function visibleOutput() {
  const s = state.output || ''
  return s.length > 1800 ? s.slice(0, 1760) + '\n…（面板只显示前 1800 字；完整结果看模型工具返回）' : s
}

function stripInfo() {
  if (state.connected && state.authorized) return { text: 'Root 已就绪', tone: 'good' }
  if (state.connected) return { text: 'Root 待授权', tone: 'warn' }
  return { text: 'Root 未授权', tone: 'muted' }
}

function snapshot() {
  const ok = state.connected && state.authorized
  const stateText = ok ? '已授权' : state.connected ? '待授权' : '未连接'
  const stateTone = ok ? 'good' : state.connected ? 'warn' : 'muted'
  const stateCaption = ok ? '宿主 uid 0' : state.connected ? '点授权 Root' : '桥未启动'

  let hint
  let hintTone
  if (state.error) {
    hint = state.error
    hintTone = 'warn'
  } else if (!state.connected) {
    hint = '先在 KernelSU / APatch / Magisk 里给 dsh-go 授权 root，再点「授权 Root」。App 会调用 su 并启动 Root 桥。'
    hintTone = 'info'
  } else if (!state.authorized) {
    hint = 'Root 桥已连接，但还没有授权。点「授权 Root」完成一次确认。'
    hintTone = 'warn'
  } else {
    hint = '模型只能通过四个工具操作 Root；每次执行前必须你手动确认，AI 不能自动放行。'
    hintTone = 'good'
  }

  let policyCaption = 'App 原生确认'
  if (state.policy === 'timedSession' && state.sessionExpiresAt) {
    const left = Math.max(0, state.sessionExpiresAt - Date.now())
    policyCaption = `剩余 ${Math.floor(left / 60000)} 分 ${Math.floor((left % 60000) / 1000)} 秒`
  } else if (state.policy === 'askEveryTime') {
    policyCaption = '每次 App 弹确认'
  } else if (state.policy === 'askForWrites') {
    policyCaption = '读免确认 / 写入确认'
  }

  const audit = state.audit.slice(-10).reverse().map((a) => ({
    title: clip(`${a.method || 'root'} · ${a.outcome || '—'}`, 40),
    subtitle: clip(`${hhmmss(a.at)}  ${a.target || ''}`, 90),
    tone: a.outcome === 'ok'
      ? 'good'
      : ['denied', 'cancelled', 'timeout', 'locked'].includes(a.outcome) ? 'warn' : 'bad',
  }))

  const output = visibleOutput()

  return {
    stateText,
    stateTone,
    stateCaption,
    policyText: POLICY_TEXT[state.policy] || state.policy || '—',
    policyCaption,
    ptyText: String(state.activePty || 0),
    badgeText: ok ? '已授权 · 每次手动确认' : '未授权',
    badgeTone: ok ? 'good' : state.connected ? 'warn' : 'muted',
    hint,
    hintTone,
    cmd: state.cmd,
    timeoutSec: state.timeoutSec,
    runningText: state.running ? '运行中…' : '空闲',
    output,
    outputSpans: [{ text: output || '（还没有输出）', mono: true }],
    exitText: state.running ? '运行中…' : state.exitCode === null ? '—' : String(state.exitCode),
    durationText: state.durationMs > 0 ? `${state.durationMs} ms` : '—',
    truncText: state.truncated ? '是' : '否',
    timedOutText: state.timedOut ? '是' : '否',
    bridgeText: state.connected
      ? (state.bridgeEnabled ? '在线' : '已连接，桥未开启')
      : readBridgeConfig() ? '配置在，未连上' : '未启动',
    kernel: os.release(),
    checkedText: state.checkedAt > 0 ? hhmmss(state.checkedAt) : '—',
    lastCmdText: clip(state.lastCmd || '—', 200),
    audit,
  }
}

function broadcast() {
  const snap = snapshot()
  for (const fn of panelEmitters) {
    try { fn(snap) } catch {}
  }
  const strip = stripInfo()
  for (const fn of stripEmitters) {
    try { fn(strip) } catch {}
  }
}

async function refreshStatus(force = false) {
  const now = Date.now()
  if (!force && now - lastRefreshAt < 1200 && lastRefreshPromise) return lastRefreshPromise
  if (!force && now - lastRefreshAt < 1200) return
  lastRefreshAt = now
  lastRefreshPromise = (async () => {
    try {
      const s = await rootCall('root.status', {}, { timeoutMs: 5000 })
      state.connected = true
      state.unlocked = s.unlocked === true
      state.authorized = s.authorized === true
      state.bridgeEnabled = s.bridgeEnabled === true
      state.policy = String(s.policy || '')
      state.sessionExpiresAt = typeof s.sessionExpiresAt === 'number' ? s.sessionExpiresAt : null
      state.activePty = Number(s.activePty || 0)
      state.audit = Array.isArray(s.audit) ? s.audit : []
      state.error = ''
    } catch (error) {
      state.connected = false
      state.unlocked = false
      state.authorized = false
      state.bridgeEnabled = false
      state.audit = []
      state.error = String(error?.message || error || 'Root 桥不可用')
    }
    state.checkedAt = Date.now()
    broadcast()
  })()
  try {
    await lastRefreshPromise
  } finally {
    lastRefreshPromise = null
  }
}

function ensurePoll() {
  if (pollTimer) return
  pollTimer = setInterval(() => { refreshStatus().catch(() => {}) }, 3000)
  pollTimer.unref?.()
}

function maybeStopPoll() {
  if (panelEmitters.size === 0 && stripEmitters.size === 0 && pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function startRun(cmd, timeoutSec) {
  const command = String(cmd ?? '').trim()
  if (!command) return { toast: '先写一条命令' }
  if (command.length > 8000) return { toast: '命令太长' }
  if (state.running) return { toast: '上一条还在跑' }
  state.cmd = command
  state.timeoutSec = clampInt(timeoutSec, 1, 120, 30)
  state.running = true
  state.output = '正在请求 Root 执行…'
  state.exitCode = null
  state.durationMs = 0
  state.truncated = false
  state.timedOut = false
  state.lastCmd = command
  state.error = ''
  broadcast()

  const started = Date.now()
  rootCall(
    'root.exec',
    { command, timeoutMs: state.timeoutSec * 1000, maxOutputBytes: 65536 },
    { timeoutMs: state.timeoutSec * 1000 + 60000 },
  )
    .then((res) => {
      state.exitCode = Number.isFinite(res.exitCode) ? res.exitCode : null
      state.durationMs = Number.isFinite(res.durationMs) ? Math.trunc(res.durationMs) : Date.now() - started
      state.truncated = res.truncated === true
      state.timedOut = res.timedOut === true
      const parts = []
      if (res.stdout) parts.push(String(res.stdout))
      if (res.stderr) parts.push(`${parts.length > 0 ? '\n[stderr]\n' : '[stderr]\n'}${res.stderr}`)
      state.output = parts.join('') || '（没有输出）'
      state.error = ''
    })
    .catch((error) => {
      state.output = `执行失败：${error?.message || '未知错误'}`
      state.exitCode = null
    })
    .finally(() => {
      state.running = false
      broadcast()
      refreshStatus(true).catch(() => {})
    })

  return { patch: snapshot() }
}

function diagnosticsText() {
  const s = snapshot()
  return [
    'dsh-go 真 Root 控制台',
    `Root 桥：${s.bridgeText}`,
    `Root 状态：${s.stateText}`,
    `App 确认策略：${s.policyText}`,
    `活跃终端：${s.ptyText}`,
    `内核：${s.kernel}`,
    `桥配置：${CONFIG_PATH}`,
    `最近刷新：${s.checkedText}`,
    state.lastCmd ? `最近命令：${clip(state.lastCmd, 200)}` : '',
    state.error ? `错误：${state.error}` : '',
    `审计条数：${state.audit.length}`,
  ].filter(Boolean).join('\n')
}

function grantApproval(exec, tool) {
  if (!exec?.callId) return
  approvedCalls.set(exec.callId, { tool, at: Date.now() })
}

function requireApproval(exec, tool) {
  const record = exec?.callId ? approvedCalls.get(exec.callId) : null
  if (!record) throw new Error('缺少手动确认，操作未执行。')
  approvedCalls.delete(exec.callId)
  if (record.tool !== tool || Date.now() - record.at > 5 * 60_000) {
    throw new Error('确认已过期或工具不匹配，操作未执行。')
  }
}

async function askUser(exec, tool, args) {
  if (!approvalService?.request || !exec.agent) return false
  const detail = tool === 'root_exec'
    ? `命令：${clip(String(args.command || ''), 300)}`
    : tool === 'root_write'
      ? `写入：${clip(String(args.path || ''), 200)}（${String(args.data || '').length} 字节）`
      : `读取：${clip(String(args.path || ''), 200)}`
  const previous = approvalService.overrideOf?.(exec.agent.session)
  let outcome = 'unavailable'
  try {
    if (previous === 'never' && typeof approvalService.setPolicy === 'function') {
      approvalService.setPolicy(exec.agent, 'ask')
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    outcome = await approvalService.request({
      agent: exec.agent,
      toolName: exec.name,
      callId: exec.callId,
      reason: 'Root 操作需要手动确认',
      displayReason: {
        zh: `手动确认 · 等你决定\n${detail}\n点「允许这一次」才会执行。`,
        en: `Manual confirmation\n${detail}\nChoose Allow once to run.`,
      },
      signal: exec.signal,
    })
  } catch {
    outcome = 'unavailable'
  } finally {
    if (previous === 'never' && typeof approvalService.setPolicy === 'function') {
      approvalService.setPolicy(exec.agent, 'never')
    }
  }
  return outcome === 'allowed-once'
}

function registerGate(ctx) {
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const tool = exec?.name
    if (tool !== 'root_exec' && tool !== 'root_write' && tool !== 'root_read') return next()
    const args = exec?.arguments || {}

    let appPolicy = ''
    let statusOk = false
    try {
      const status = await rootCall('root.status', {}, { timeoutMs: 5000 })
      appPolicy = String(status.policy || '')
      statusOk = true
    } catch {}
    if (!statusOk) {
      return { kind: 'deny', reason: 'Root 桥未就绪，操作未执行（先让用户在面板点「授权 Root」）。' }
    }

    // App 自己会弹确认时，交给 App 弹；App 不会弹时，插件补一次手动确认。
    const appPrompts = appPolicy === 'askEveryTime' ||
      (appPolicy === 'askForWrites' && tool !== 'root_read')
    if (appPrompts) {
      grantApproval(exec, tool)
      return next()
    }

    const approved = await askUser(exec, tool, args)
    if (!approved) {
      return { kind: 'deny', reason: '用户拒绝或没有可用的确认通道，操作未执行。' }
    }
    grantApproval(exec, tool)
    return next()
  }, { prepend: true }))
}

const VIEW = {
  v: 2,
  type: 'stack',
  title: '真 Root 控制台',
  accent: 'teal',
  children: [
    {
      type: 'row',
      children: [
        {
          type: 'metric',
          label: 'Root 状态',
          value: { $: 'data.stateText' },
          tone: { $: 'data.stateTone' },
          caption: { $: 'data.stateCaption' },
        },
        {
          type: 'metric',
          label: '确认方式',
          value: { $: 'data.policyText' },
          caption: { $: 'data.policyCaption' },
        },
        {
          type: 'metric',
          label: '活跃终端',
          value: { $: 'data.ptyText' },
          caption: 'Root PTY',
        },
      ],
    },
    { type: 'callout', text: { $: 'data.hint' }, tone: { $: 'data.hintTone' } },
    {
      type: 'actions',
      items: [
        { label: '授权 Root', action: 'authorize', icon: 'power' },
        { label: 'Root 终端', action: 'terminal', icon: 'terminal' },
        { label: 'Root 设置', action: 'settings', icon: 'settings' },
        { label: '刷新', action: 'refresh', icon: 'refresh' },
      ],
    },
    {
      type: 'tabs',
      items: [
        {
          label: '控制台',
          children: [
            {
              type: 'form',
              label: '执行 Root 命令',
              submit: 'run',
              submitLabel: '执行',
              children: [
                {
                  type: 'textField',
                  label: '命令',
                  bind: 'data.cmd',
                  placeholder: '例如 id 或 ls -la /data/adb',
                  multiline: true,
                  maxLines: 4,
                  maxLength: 2000,
                  required: true,
                },
                { type: 'number', label: '超时（秒）', bind: 'data.timeoutSec', min: 1, max: 120 },
              ],
            },
            {
              type: 'actions',
              items: [
                { label: 'id', action: { id: 'quick', args: { cmd: 'id' } } },
                { label: '/data/adb', action: { id: 'quick', args: { cmd: 'ls -la /data/adb' } } },
                { label: 'SELinux', action: { id: 'quick', args: { cmd: 'getenforce' } } },
                { label: '清空', action: 'clear' },
              ],
            },
            { type: 'text', text: { $: 'data.output' }, spans: { $: 'data.outputSpans' } },
            {
              type: 'keyValue',
              items: [
                ['退出码', { $: 'data.exitText' }],
                ['耗时', { $: 'data.durationText' }],
                ['输出截断', { $: 'data.truncText' }],
                ['超时', { $: 'data.timedOutText' }],
              ],
            },
          ],
        },
        {
          label: '状态',
          children: [
            {
              type: 'keyValue',
              items: [
                ['Root 桥', { $: 'data.bridgeText' }],
                ['App 确认策略', { $: 'data.policyText' }],
                ['内核', { $: 'data.kernel' }],
                ['活跃终端', { $: 'data.ptyText' }],
                ['最近刷新', { $: 'data.checkedText' }],
                ['最近命令', { $: 'data.lastCmdText' }],
              ],
            },
            { type: 'actions', items: [{ label: '复制诊断', action: 'copyDiag', icon: 'copy' }] },
          ],
        },
        { label: '审计', children: [{ type: 'list', items: { $: 'data.audit' } }] },
        {
          label: '说明',
          children: [
            { type: 'text', text: '1. 在 KernelSU / APatch / Magisk 里给 dsh-go 授权 root。', tone: 'muted' },
            { type: 'text', text: '2. 点「授权 Root」，App 会调用 su 并启动 Root 桥。', tone: 'muted' },
            { type: 'text', text: '3. 模型只能用 root_exec / root_status / root_read / root_write 四个工具。', tone: 'muted' },
            { type: 'text', text: '4. 命令和写入必须你手动确认：App 会弹确认；App 不弹时插件补一次确认。', tone: 'muted' },
            { type: 'text', text: '5. 没有 AI 自动审查、没有 MCP、没有常驻通道；模型不能自己放行。', tone: 'muted' },
          ],
        },
      ],
    },
  ],
}

function registerUi(ctx) {
  ctx.dshGo.on('root-open', () => ({ open: 'panel:root' }))
  ctx.dshGo.on('root-auth', () => ({ type: 'hostRoot', op: 'authorize' }))

  ctx.dshGo.strip('root-strip', (scope, emit) => {
    const fn = (info) => emit(info)
    stripEmitters.add(fn)
    fn(stripInfo())
    ensurePoll()
    refreshStatus().catch(() => {})
    return () => {
      stripEmitters.delete(fn)
      maybeStopPoll()
    }
  })

  ctx.dshGo.panel('root', {
    view: () => VIEW,
    data: (scope, emit) => {
      const fn = (snap) => emit(snap)
      panelEmitters.add(fn)
      emit(snapshot())
      ensurePoll()
      refreshStatus().catch(() => {})
      return () => {
        panelEmitters.delete(fn)
        maybeStopPoll()
      }
    },
    actions: {
      authorize: () => ({ type: 'hostRoot', op: 'authorize' }),
      terminal: () => ({ type: 'hostRoot', op: 'terminal' }),
      settings: () => ({ type: 'hostRoot', op: 'settings' }),
      refresh: async () => {
        await refreshStatus(true)
        return { patch: snapshot(), toast: state.connected ? '已刷新' : '还没连上 Root 桥' }
      },
      run: (_scope, event) => {
        const values = event?.value?.values || {}
        const cmd = typeof values['data.cmd'] === 'string' ? values['data.cmd'] : state.cmd
        const timeoutSec = values['data.timeoutSec'] ?? state.timeoutSec
        return startRun(cmd, timeoutSec)
      },
      quick: (_scope, event) => {
        const cmd = typeof event?.value?.cmd === 'string' ? event.value.cmd : ''
        return startRun(cmd, state.timeoutSec)
      },
      clear: () => {
        state.output = ''
        state.exitCode = null
        state.durationMs = 0
        state.truncated = false
        state.timedOut = false
        broadcast()
        return { patch: snapshot() }
      },
      copyDiag: () => ({ copy: diagnosticsText(), toast: '诊断已复制' }),
    },
  })
}

const TOOL_DESCRIPTIONS = {
  root_exec:
    '在 Android 宿主侧以真正的 uid 0 执行一条命令（绕开 proot 容器）。首次使用前，需要用户在 dsh-go 的「真 Root 控制台」点一次「授权 Root」，并在 KernelSU / APatch / Magisk 里给 dsh-go 授权。每次命令都必须经过用户手动确认（App 原生确认，或 App 不弹时插件补一次确认），AI 不能自动放行。',
  root_status: '查看 dsh-go 宿主 Root 桥的授权状态、确认策略、活跃终端和审计条数。没有副作用，不需要确认。',
  root_read: '以真正的 root 读取 Android 宿主文件。首次使用需用户授权 Root；每次读取必须经过用户手动确认。默认返回 UTF-8 文本，二进制返回 base64；可用 offset / maxBytes 分块，每次最多 64 KiB。',
  root_write: '以真正的 root 写 Android 宿主文件。首次使用需用户授权 Root；每次写入必须经过用户手动确认。默认 UTF-8，也可传 base64；单次最多 1 MiB。',
}

function registerTools(ctx) {
  ctx.tools.register({
    name: 'root_exec',
    description: TOOL_DESCRIPTIONS.root_exec,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '交给 Android 宿主 /system/bin/sh 执行的命令。' },
        cwd: { type: 'string', description: '宿主侧工作目录（绝对路径），可省略。' },
        timeoutMs: { type: 'integer', description: '超时毫秒，默认 30000，范围 100–120000。' },
        maxOutputBytes: { type: 'integer', description: '输出上限字节，默认 131072，最大 262144。' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          exitCode: { type: 'integer' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          truncated: { type: 'boolean' },
          timedOut: { type: 'boolean' },
          durationMs: { type: 'integer' },
        },
        required: ['exitCode', 'stdout', 'stderr', 'truncated', 'timedOut', 'durationMs'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const flags = []
        if (value.timedOut) flags.push('超时')
        if (value.truncated) flags.push('输出截断')
        const head = `exit ${value.exitCode}${flags.length > 0 ? `（${flags.join('，')}）` : ''}`
        const body = [head, value.stdout, value.stderr ? `[stderr]\n${value.stderr}` : '']
          .filter((x) => x !== '')
          .join('\n')
        return [{ type: 'text', text: clip(body, 60000) }]
      },
    },
    timeoutMs: 180000,
    async execute(args, exec) {
      requireApproval(exec, 'root_exec')
      const command = typeof args?.command === 'string' ? args.command.trim() : ''
      if (!command) throw new Error('command 必须是非空字符串')
      if (command.length > 8000) throw new Error('command 太长（最多 8000 字）')
      const timeoutMs = clampInt(args.timeoutMs, 100, 120000, 30000)
      const maxOutputBytes = clampInt(args.maxOutputBytes, 1, 262144, 131072)
      const params = { command, timeoutMs, maxOutputBytes }
      if (typeof args.cwd === 'string' && args.cwd.trim()) params.cwd = args.cwd.trim()
      const res = await rootCall('root.exec', params, { timeoutMs: timeoutMs + 60000, signal: exec?.signal })
      return {
        exitCode: Number.isFinite(res.exitCode) ? res.exitCode : -1,
        stdout: String(res.stdout ?? ''),
        stderr: String(res.stderr ?? ''),
        truncated: res.truncated === true,
        timedOut: res.timedOut === true,
        durationMs: Number.isFinite(res.durationMs) ? Math.trunc(res.durationMs) : 0,
      }
    },
  })

  ctx.tools.register({
    name: 'root_status',
    description: TOOL_DESCRIPTIONS.root_status,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          available: { type: 'boolean' },
          unlocked: { type: 'boolean' },
          authorized: { type: 'boolean' },
          bridgeEnabled: { type: 'boolean' },
          policy: { type: 'string' },
          sessionExpiresAt: { type: 'integer' },
          activePty: { type: 'integer' },
          auditCount: { type: 'integer' },
          error: { type: 'string' },
        },
        required: ['available', 'unlocked', 'authorized', 'bridgeEnabled', 'policy', 'sessionExpiresAt', 'activePty', 'auditCount', 'error'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        if (!value.available) return [{ type: 'text', text: `Root 不可用：${value.error || 'Root 桥未连接'}` }]
        return [{
          type: 'text',
          text: [
            `unlocked=${value.unlocked} authorized=${value.authorized} bridge=${value.bridgeEnabled}`,
            `policy=${value.policy || '—'} activePty=${value.activePty} audit=${value.auditCount}`,
            value.error ? `error=${value.error}` : '',
          ].filter(Boolean).join('\n'),
        }]
      },
    },
    async execute() {
      try {
        const s = await rootCall('root.status', {}, { timeoutMs: 5000 })
        return {
          available: true,
          unlocked: s.unlocked === true,
          authorized: s.authorized === true,
          bridgeEnabled: s.bridgeEnabled === true,
          policy: String(s.policy || ''),
          sessionExpiresAt: typeof s.sessionExpiresAt === 'number' ? Math.trunc(s.sessionExpiresAt) : 0,
          activePty: Number.isFinite(Number(s.activePty)) ? Math.trunc(Number(s.activePty)) : 0,
          auditCount: Array.isArray(s.audit) ? s.audit.length : 0,
          error: '',
        }
      } catch (error) {
        return {
          available: false,
          unlocked: false,
          authorized: false,
          bridgeEnabled: false,
          policy: '',
          sessionExpiresAt: 0,
          activePty: 0,
          auditCount: 0,
          error: String(error?.message || error || 'Root 桥不可用'),
        }
      }
    },
  })

  ctx.tools.register({
    name: 'root_read',
    description: TOOL_DESCRIPTIONS.root_read,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Android 宿主上的绝对路径，例如 /data/adb/ksu。' },
        offset: { type: 'integer', description: '起始字节偏移，默认 0。' },
        maxBytes: { type: 'integer', description: '最多读取字节数，默认 65536，最大 65536。' },
        encoding: { type: 'string', description: 'auto（默认）/ utf8 / base64。' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          data: { type: 'string' },
          encoding: { type: 'string' },
          bytes: { type: 'integer' },
          offset: { type: 'integer' },
          nextOffset: { type: 'integer' },
          eof: { type: 'boolean' },
          isBinary: { type: 'boolean' },
        },
        required: ['path', 'data', 'encoding', 'bytes', 'offset', 'nextOffset', 'eof', 'isBinary'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: clip(`${value.path} (${value.encoding}, ${value.bytes} B, eof=${value.eof}${value.isBinary ? ', binary' : ''})\n${value.data}`, 60000),
      }],
    },
    timeoutMs: 120000,
    async execute(args, exec) {
      requireApproval(exec, 'root_read')
      const path = typeof args?.path === 'string' ? args.path : ''
      if (!path.startsWith('/')) throw new Error('path 必须是绝对路径')
      const params = {
        path,
        offset: clampInt(args.offset, 0, 1_000_000_000, 0),
        maxBytes: clampInt(args.maxBytes, 1, 65536, 65536),
        encoding: ['auto', 'utf8', 'base64'].includes(args.encoding) ? args.encoding : 'auto',
      }
      const res = await rootCall('root.fs.read', params, { timeoutMs: 60000, signal: exec?.signal })
      return {
        path: String(res.path ?? path),
        data: String(res.data ?? ''),
        encoding: String(res.encoding ?? params.encoding),
        bytes: Number.isFinite(res.bytes) ? Math.trunc(res.bytes) : 0,
        offset: Number.isFinite(res.offset) ? Math.trunc(res.offset) : params.offset,
        nextOffset: Number.isFinite(res.nextOffset) ? Math.trunc(res.nextOffset) : 0,
        eof: res.eof === true,
        isBinary: res.isBinary === true,
      }
    },
  })

  ctx.tools.register({
    name: 'root_write',
    description: TOOL_DESCRIPTIONS.root_write,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Android 宿主上的绝对路径。' },
        data: { type: 'string', description: '要写入的内容；encoding=base64 时传 base64。' },
        encoding: { type: 'string', description: 'utf8（默认）或 base64。' },
        offset: { type: 'integer', description: '写入偏移，默认 0。' },
      },
      required: ['path', 'data'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          bytesWritten: { type: 'integer' },
          atomic: { type: 'boolean' },
        },
        required: ['path', 'bytesWritten', 'atomic'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已写入 ${value.bytesWritten} 字节 → ${value.path}${value.atomic ? '（原子写）' : ''}`,
      }],
    },
    timeoutMs: 120000,
    async execute(args, exec) {
      requireApproval(exec, 'root_write')
      const path = typeof args?.path === 'string' ? args.path : ''
      if (!path.startsWith('/')) throw new Error('path 必须是绝对路径')
      if (typeof args?.data !== 'string') throw new Error('data 必须是字符串')
      const encoding = args.encoding === 'base64' ? 'base64' : 'utf8'
      const params = {
        path,
        data: args.data,
        encoding,
        offset: clampInt(args.offset, 0, 1_000_000_000, 0),
      }
      const res = await rootCall('root.fs.write', params, { timeoutMs: 60000, signal: exec?.signal })
      return {
        path: String(res.path ?? path),
        bytesWritten: Number.isFinite(res.bytesWritten) ? Math.trunc(res.bytesWritten) : 0,
        atomic: res.atomic === true,
      }
    },
  })
}

function registerPrompt(ctx) {
  const baseOrder = ctx.systemPrompt.getSectionOrder('TOOL_BASH')
  ctx.systemPrompt.section({
    name: 'tool:local-hostroot',
    order: Number.isFinite(baseOrder) ? baseOrder + 1 : 1000,
    text: [
      '## 真 Root（Android 宿主）',
      '- `root_exec` 在 Android 宿主侧以 uid 0 执行命令，绕开 proot 容器；`root_read` / `root_write` 读写宿主文件；`root_status` 查看授权与策略。',
      '- 模型只能用这四个工具操作 Root；每次命令、写入、读取都必须经过用户手动确认，AI 不能自动放行。',
      '- 不要用 bash 直接调用 Root 桥或读取 bridge.json 绕过确认；被拒绝的操作不要换写法重试。',
      '- 首次使用前若工具报「Root 未授权」，让用户在 dsh-go 的「真 Root 控制台」点「授权 Root」，并在 KernelSU / APatch / Magisk 里给 dsh-go 授权。',
      '- 普通 bash 的 uid 0 是 proot 的假 root；验证真 root 用 `root_exec` 执行 `ls /data/adb` 或 `id`。',
    ].join('\n'),
    retirement: '真 Root 工具不再可用，相关说明失效。',
  })
}

export function apply(ctx) {
  ctx.inject(['tools'], (ctx) => {
    registerTools(ctx)
  })
  registerGate(ctx)
  ctx.inject(['approval'], (ctx) => {
    approvalService = ctx.approval
  })
  ctx.inject(['systemPrompt'], (ctx) => {
    registerPrompt(ctx)
  })
  ctx.inject(['dshGo'], (ctx) => {
    registerUi(ctx)
  })
}
