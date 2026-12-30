// local-hostroot — dsh-go 的「真 Root 控制台」。
//
// 1) 清单声明 host-root，App 的 RootAccessGate 因此解锁 Root 基建；
// 2) 面板「授权 Root」走 App 原生 hostRoot 效果，由 App 调 su 并启动宿主 Root 桥；
// 3) 插件通过 /var/lib/dsh-app/root/bridge.json 的抽象 socket 调 root.exec / root.fs.*；
// 4) 把 root_exec / root_status / root_read / root_write 注册成模型工具。
import fs from 'node:fs'
import os from 'node:os'
import { rootCall, readBridgeConfig, CONFIG_PATH } from './root-bridge.js'
import { ensureWorker, workerExec, workerRead, workerWrite, workerReady, stopWorker } from './worker.js'
import {
  analyzeKeywords,
  uniqueKeywords,
  mergeKeywords,
  buildSpans,
  buildReviewPrompt,
  parseReview,
  collectReviewText,
  displayReasonFor,
  REVIEW_SYSTEM,
} from './review.js'

export const name = 'local-hostroot'

const POLICY_TEXT = {
  askEveryTime: '每次询问',
  askForWrites: '写入时询问',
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
  review: null,
  reviewText: '',
  reviewSpans: [],
  reviewKeywordItems: [],
  pending: null,
}

const panelEmitters = new Set()
const stripEmitters = new Set()
const reviewedCalls = new Map()
let pollTimer = null
let lastRefreshAt = 0
let lastRefreshPromise = null
let llmService = null
let sessionsService = null
let approvalService = null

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
  const ok = state.connected && state.authorized
  if (ok) return { text: 'Root 已就绪', tone: 'good' }
  if (state.connected) return { text: 'Root 待授权', tone: 'warn' }
  if (readBridgeConfig()) return { text: 'Root 桥未连接', tone: 'warn' }
  return { text: 'Root 未授权', tone: 'muted' }
}

function aiHint() {
  const appPolicy = state.policy
  const appNote = appPolicy === 'askEveryTime'
    ? ' App 的 Root 策略仍是「每次都确认」，AI 通过后 App 还会自己弹一次；这是 App 原生限制，插件改不了。'
    : appPolicy === 'askForWrites'
      ? ' App 的 Root 策略是「只确认写入和命令」，写入/命令仍会弹 App 确认。'
      : appPolicy === 'timedSession'
        ? ' App 的 Root 策略是限时会话；会话到期后 App 会恢复确认。'
        : ''
  const workerNote = workerReady()
    ? ' 常驻 Root 通道在线：不再受 App 15 分钟限时会话限制，重启 dsh-go 后失效。'
    : ' 想不再受 App 15 分钟限制，到「状态」页签点「建立常驻通道」，在 App 弹窗允许一次即可。'
  return `全权交给 AI：通过直接执行；AI 拒绝时弹窗让你抉择，「允许运行」就执行。${workerNote}${appNote}`
}

function snapshot() {
  const ok = state.connected && state.authorized
  const stateText = ok ? '已授权' : state.connected ? '桥已连接' : '未授权'
  const stateTone = ok ? 'good' : state.connected ? 'warn' : 'muted'
  const stateCaption = ok
    ? '宿主 uid 0'
    : state.connected ? '等待授权' : '点下方授权'

  let hint
  let hintTone
  if (state.error) {
    hint = state.error
    hintTone = 'warn'
  } else if (!state.connected) {
    hint = '先在 KernelSU / APatch / Magisk 里给 dsh-go 授权，再点「授权 Root」。App 会调用 su 并启动宿主 Root 桥。'
    hintTone = 'info'
  } else if (!state.authorized) {
    hint = 'Root 桥已连接，但还没有授权。点「授权 Root」完成一次确认。'
    hintTone = 'warn'
  } else if (state.policy === 'askEveryTime') {
    hint = 'AI 审查通过直接执行；但 App 的 Root 策略是「每次都确认」，App 还会自己弹一次（App 原生层，插件改不了）。'
    hintTone = 'warn'
  } else if (state.policy === 'askForWrites') {
    hint = 'AI 审查通过直接执行；App 的 Root 策略是「只确认写入和命令」，写入/命令 App 还会弹一次（App 原生层，插件改不了）。'
    hintTone = 'warn'
  } else {
    hint = '真 Root 已就绪：AI 审查通过直接执行；AI 拒绝时弹窗由你决定。'
    hintTone = 'good'
  }

  let sessionText = ''
  if (state.policy === 'timedSession' && state.sessionExpiresAt) {
    const left = Math.max(0, state.sessionExpiresAt - Date.now())
    sessionText = `剩余 ${Math.floor(left / 60000)} 分 ${Math.floor((left % 60000) / 1000)} 秒`
  }

  const audit = state.audit.slice(-10).reverse().map((a) => ({
    title: clip(`${a.method || 'root'} · ${a.outcome || '—'}`, 40),
    subtitle: clip(`${hhmmss(a.at)}  ${a.target || ''}`, 90),
    tone: a.outcome === 'ok'
      ? 'good'
      : ['denied', 'cancelled', 'timeout', 'locked'].includes(a.outcome) ? 'warn' : 'bad',
  }))

  return {
    stateText,
    stateTone,
    stateCaption,
    hint,
    hintTone,
    policyText: POLICY_TEXT[state.policy] || state.policy || '—',
    sessionText,
    cmd: state.cmd,
    timeoutSec: state.timeoutSec,
    runningText: state.running ? '运行中…' : '空闲',
    output: visibleOutput(),
    exitText: state.running ? '运行中…' : state.exitCode === null ? '—' : String(state.exitCode),
    durationText: state.durationMs > 0 ? `${state.durationMs} ms` : '—',
    truncText: state.truncated ? '是' : '否',
    timedOutText: state.timedOut ? '是' : '否',
    bridgeText: state.connected
      ? (state.bridgeEnabled ? '在线' : '已连接，桥未开启')
      : readBridgeConfig() ? '配置在，未连上' : '未启动',
    kernel: os.release(),
    ptyText: String(state.activePty || 0),
    checkedText: state.checkedAt > 0 ? hhmmss(state.checkedAt) : '—',
    audit,
    reviewTitle: state.review
      ? `最近审查 · ${state.review.tool || 'root'} · ${
        state.review.decision === 'allow' ? '通过' : state.review.decision === 'deny' ? '拒绝' : '审查中'
      }`
      : '还没有审查记录',
    reviewText: state.reviewText || '（还没有待审命令）',
    reviewSpans: state.reviewSpans.length > 0
      ? state.reviewSpans
      : [{ text: state.reviewText || '（还没有待审命令）', mono: true }],
    reviewDecision: state.review
      ? (state.review.decision === 'allow' ? '通过' : state.review.decision === 'deny' ? '拒绝' : '审查中')
      : '—',
    reviewRisk: state.review
      ? (state.review.risk === 'high' ? '高' : state.review.risk === 'medium' ? '中' : state.review.risk === 'low' ? '低' : '—')
      : '—',
    reviewReason: state.review?.reason || '—',
    reviewCategories: state.review?.categories?.length ? state.review.categories.join('、') : '—',
    reviewKeywordItems: state.reviewKeywordItems,
    pendingText: state.pending
      ? `自动审查未放行：${clip(state.pending.cmd, 40)}`
      : '没有待确认的操作。',
    pendingTone: state.pending ? 'warn' : 'info',
    modeHint: aiHint(),
    workerText: workerReady() ? '常驻通道在线' : '按需启动',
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
  pollTimer = setInterval(() => {
    refreshStatus().catch(() => {})
  }, 3000)
  pollTimer.unref?.()
}

function maybeStopPoll() {
  if (panelEmitters.size === 0 && stripEmitters.size === 0 && pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function looksBinary(buf) {
  for (let i = 0; i < Math.min(buf.length, 4096); i++) {
    const b = buf[i]
    if (b === 0) return true
    if (b < 7 || (b > 13 && b < 32)) return true
  }
  return false
}

async function execRoot(command, opts = {}) {
  const timeoutMs = clampInt(opts.timeoutMs, 100, 120000, 30000)
  const maxOutputBytes = clampInt(opts.maxOutputBytes, 1, 262144, 131072)
  const started = Date.now()
  try {
    const ready = workerReady() || await ensureWorker()
    if (ready) {
      const full = opts.cwd ? `cd ${shellQuote(opts.cwd)} && ${command}` : command
      const res = await workerExec(full, { timeoutMs, maxOutputBytes })
      return { ...res, durationMs: Number.isFinite(res.durationMs) ? res.durationMs : Date.now() - started }
    }
  } catch {}
  const params = { command, timeoutMs, maxOutputBytes }
  if (opts.cwd) params.cwd = opts.cwd
  const res = await rootCall('root.exec', params, { timeoutMs: timeoutMs + 60000, signal: opts.signal })
  return res
}

async function readRoot(path, opts = {}) {
  const offset = clampInt(opts.offset, 0, 1_000_000_000, 0)
  const maxBytes = clampInt(opts.maxBytes, 1, 65536, 65536)
  const encoding = ['auto', 'utf8', 'base64'].includes(opts.encoding) ? opts.encoding : 'auto'
  try {
    const ready = workerReady() || await ensureWorker()
    if (ready) {
      const buf = await workerRead(path, { offset, maxBytes })
      const binary = looksBinary(buf)
      const actual = encoding === 'base64' ? 'base64' : encoding === 'utf8' ? 'utf8' : (binary ? 'base64' : 'utf8')
      return {
        path,
        data: actual === 'base64' ? buf.toString('base64') : buf.toString('utf8'),
        encoding: actual,
        bytes: buf.length,
        offset,
        nextOffset: offset + buf.length,
        eof: buf.length < maxBytes,
        isBinary: binary,
      }
    }
  } catch {}
  return rootCall('root.fs.read', { path, offset, maxBytes, encoding }, { timeoutMs: 60000 })
}

async function writeRoot(path, data, opts = {}) {
  const offset = clampInt(opts.offset, 0, 1_000_000_000, 0)
  const encoding = opts.encoding === 'base64' ? 'base64' : 'utf8'
  try {
    const ready = workerReady() || await ensureWorker()
    if (ready) {
      const buf = encoding === 'base64' ? Buffer.from(data, 'base64') : Buffer.from(data, 'utf8')
      const bytes = await workerWrite(path, buf, { offset })
      return { path, bytesWritten: bytes, atomic: offset === 0 }
    }
  } catch {}
  return rootCall('root.fs.write', { path, data, encoding, offset }, { timeoutMs: 60000 })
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
  execRoot(command, { timeoutMs: state.timeoutSec * 1000, maxOutputBytes: 65536 })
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

function grantReview(exec, tool) {
  if (!exec?.callId) return
  reviewedCalls.set(exec.callId, { decision: 'allow', tool, at: Date.now() })
}

function consumeReview(exec, tool) {
  const key = exec?.callId
  if (!key) return false
  const record = reviewedCalls.get(key)
  if (!record) return false
  reviewedCalls.delete(key)
  if (record.decision !== 'allow' || record.tool !== tool) return false
  return Date.now() - record.at <= 5 * 60_000
}

function requireReview(exec, tool) {
  if (!consumeReview(exec, tool)) {
    throw new Error('自动审查未通过、已过期或缺少审查记录，操作未执行。')
  }
}

function setReview(review, text) {
  state.review = review
  const display = String(text ?? review?.text ?? '')
  state.reviewText = clip(display, 1800)
  const matches = analyzeKeywords(state.reviewText)
  state.reviewSpans = buildSpans(state.reviewText, matches)
  const list = review?.keywords?.length ? review.keywords : uniqueKeywords(matches)
  state.reviewKeywordItems = list.slice(0, 8).map((k) => ({
    title: clip(k.text || k.label || '关键词', 40),
    subtitle: clip(k.why || '', 80),
    trailing: k.level === 'high' ? '高风险' : k.level === 'medium' ? '需注意' : '提示',
    tone: k.level === 'high' ? 'bad' : k.level === 'medium' ? 'warn' : 'info',
  }))
  broadcast()
}

function routeFor(agent, sessionId) {
  const take = (header) => {
    const provider = header?.config?.provider
    const model = header?.config?.model
    if (typeof provider === 'string' && provider && typeof model === 'string' && model) {
      return { provider, model }
    }
    return null
  }
  try {
    const route = take(agent?.session?.requestHeader?.())
    if (route) return route
  } catch {}
  try {
    const session = sessionId ? sessionsService?.binding?.(sessionId)?.session : null
    const route = take(session?.requestHeader?.())
    if (route) return route
  } catch {}
  // 找不到当前会话的模型路由时 fail-closed，不借用别的模型。
  return null
}

function lastUserInstruction(agent, sessionId) {
  try {
    const session = agent?.session || (sessionId ? sessionsService?.binding?.(sessionId)?.session : null)
    const events = session?.snapshotEvents?.() || []
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
        const text = (event.data.content || [])
          .filter((block) => block && block.type === 'text')
          .map((block) => block.text || '')
          .join('\n')
          .trim()
        if (text) return text.slice(0, 3000)
      }
    }
  } catch {}
  return ''
}

function fallbackReview(tool, text, keywords, why) {
  const high = keywords.filter((k) => k.level === 'high')
  const medium = keywords.filter((k) => k.level === 'medium')
  const risk = high.length > 0 ? 'high' : 'medium'
  const found = high.length > 0
    ? `检测到高风险关键词：${high.map((k) => k.label || k.text).join('、')}。`
    : medium.length > 0
      ? `检测到需注意的关键词：${medium.map((k) => k.label || k.text).join('、')}。`
      : '无法自动判断。'
  return {
    tool,
    text,
    decision: 'deny',
    risk,
    reason: `自动审查模型不可用（${why}）。${found}按未放行处理，需要你人工确认。`,
    categories: high.length > 0 ? ['模型不可用', '高风险'] : ['模型不可用'],
    keywords: keywords.slice(0, 12),
  }
}

async function reviewAction({ tool, args, agent, sessionId, signal }) {
  const rawText = tool === 'root_exec'
    ? String(args?.command || '')
    : tool === 'root_write'
      ? `${args?.path || ''}\n${String(args?.data || '')}`
      : String(args?.path || '')
  const detected = uniqueKeywords(analyzeKeywords(rawText))

  if (tool === 'root_read') {
    const path = String(args?.path || '')
    const sensitive = /^\/data\/(adb|system|misc|user|data)(\/|$)/.test(path) ||
      /^\/(system|vendor|product|system_ext)(\/|$)/.test(path) ||
      /(token|key|credential|password|secret)/i.test(path)
    return {
      tool,
      text: path,
      decision: sensitive ? 'deny' : 'allow',
      risk: sensitive ? 'medium' : 'low',
      reason: sensitive ? '读取系统、其他应用数据或凭据类路径，需要你确认。' : '普通只读路径，允许。',
      categories: sensitive ? ['敏感读取'] : ['只读'],
      keywords: detected.slice(0, 8),
    }
  }

  const route = routeFor(agent, sessionId)
  if (!llmService || !route) {
    return fallbackReview(tool, rawText, detected, '没有可用的模型路由')
  }
  const prompt = buildReviewPrompt({
    tool,
    args: args || {},
    keywords: detected,
    userInstruction: lastUserInstruction(agent, sessionId),
  })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 25000)
  timer.unref?.()
  const onAbort = () => controller.abort()
  signal?.addEventListener?.('abort', onAbort, { once: true })
  try {
    const stream = llmService.stream({
      provider: route.provider,
      model: route.model,
      system: REVIEW_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0,
      sessionId: agent?.session?.id || sessionId || undefined,
      purpose: 'auto-review',
      signal: controller.signal,
    })
    const raw = await collectReviewText(stream)
    const parsed = parseReview(raw)
    return {
      tool,
      text: rawText,
      decision: parsed.decision,
      risk: parsed.risk,
      reason: parsed.reason,
      categories: parsed.categories,
      keywords: mergeKeywords(detected, parsed.keywords),
    }
  } catch (error) {
    return fallbackReview(tool, rawText, detected, `模型调用失败：${error?.message || error}`)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

async function reviewAndRun(cmd, timeoutSec, sessionId) {
  const command = String(cmd ?? '').trim()
  if (!command) return
  if (command.length > 8000) return
  const sec = clampInt(timeoutSec, 1, 120, 30)
  setReview({
    tool: 'root_exec',
    text: command,
    decision: 'reviewing',
    risk: 'medium',
    reason: '正在自动审查…',
    categories: [],
    keywords: uniqueKeywords(analyzeKeywords(command)),
  }, command)
  const review = await reviewAction({
    tool: 'root_exec',
    args: { command, timeoutMs: sec * 1000 },
    agent: null,
    sessionId,
    signal: null,
  })
  setReview(review, command)
  if (review.decision === 'allow') {
    startRun(command, sec)
  } else {
    state.pending = { cmd: command, timeoutSec: sec, review }
    broadcast()
  }
}

function toolText(tool, args) {
  if (tool === 'root_exec') return String(args?.command || '')
  if (tool === 'root_write') return `${args?.path || ''}\n${String(args?.data || '')}`
  return String(args?.path || '')
}

/**
 * AI 拒绝后把选择权交给用户：走 App 原生审批弹窗。
 * 会话审批策略是 never 时临时切到 ask，弹窗关闭后恢复。
 */
async function askUser(exec, review) {
  if (!approvalService?.request || !exec.agent) return false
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
      reason: `AI 审查拒绝：${review.reason}`,
      displayReason: displayReasonFor(review),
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

function registerReviewHook(ctx) {
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const tool = exec?.name
    if (tool !== 'root_exec' && tool !== 'root_write' && tool !== 'root_read') return next()
    const args = exec?.arguments || {}
    const text = toolText(tool, args)
    const review = await reviewAction({
      tool,
      args,
      agent: exec.agent,
      sessionId: exec.agent?.session?.id,
      signal: exec.signal,
    })
    setReview(review, text)
    if (review.decision === 'allow') {
      grantReview(exec, tool)
      return next()
    }
    // AI 拒绝：直接弹窗让用户决定；用户允许就执行，拒绝就不执行。
    const approved = await askUser(exec, review)
    if (approved) {
      state.pending = null
      broadcast()
      grantReview(exec, tool)
      return next()
    }
    // 弹窗不可用或被拒绝时，保留待办，面板「审查」页签还能点「允许运行」。
    if (tool === 'root_exec') {
      const command = String(args.command || '')
      const ms = Number(args.timeoutMs)
      if (command) {
        state.pending = {
          cmd: command,
          timeoutSec: clampInt(Number.isFinite(ms) ? ms / 1000 : 30, 1, 120, 30),
          review,
        }
        broadcast()
      }
    }
    return {
      kind: 'deny',
      reason: `AI 审查未放行：${review.reason}`,
    }
  }, { prepend: true }))
}

function diagnosticsText() {
  const s = snapshot()
  return [
    'dsh-go 真 Root 控制台',
    `Root 桥：${s.bridgeText}`,
    `Root 状态：${s.stateText}`,
    `授权策略：${s.policyText}`,
    `活跃终端：${s.ptyText}`,
    `内核：${s.kernel}`,
    `桥配置：${CONFIG_PATH}`,
    `最近刷新：${s.checkedText}`,
    state.lastCmd ? `最近命令：${clip(state.lastCmd, 200)}` : '',
    state.review ? `最近审查：${state.review.decision} · ${clip(state.review.reason, 200)}` : '',
    state.error ? `错误：${state.error}` : '',
    `审计条数：${state.audit.length}`,
  ].filter(Boolean).join('\n')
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
          label: '授权策略',
          value: { $: 'data.policyText' },
          caption: { $: 'data.sessionText' },
        },
      ],
    },
    { type: 'callout', text: { $: 'data.hint' }, tone: { $: 'data.hintTone' } },
    { type: 'text', text: { $: 'data.modeHint' }, tone: 'muted' },
    {
      type: 'actions',
      items: [
        { label: '授权 Root', action: 'authorize', icon: 'power' },
        { label: 'Root 终端', action: 'terminal', icon: 'terminal' },
        { label: 'Root 设置', action: 'settings', icon: 'settings' },
        { label: '刷新', action: 'refresh', icon: 'refresh' },
      ],
    },
    { type: 'divider' },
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
    { type: 'text', text: { $: 'data.output' } },
    {
      type: 'keyValue',
      items: [
        ['退出码', { $: 'data.exitText' }],
        ['耗时', { $: 'data.durationText' }],
        ['输出截断', { $: 'data.truncText' }],
        ['超时', { $: 'data.timedOutText' }],
      ],
    },
    {
      type: 'tabs',
      items: [
        {
          label: '状态',
          children: [
            {
              type: 'keyValue',
              items: [
                ['Root 桥', { $: 'data.bridgeText' }],
                ['内核', { $: 'data.kernel' }],
                ['活跃终端', { $: 'data.ptyText' }],
                ['常驻通道', { $: 'data.workerText' }],
                ['最近刷新', { $: 'data.checkedText' }],
              ],
            },
            { type: 'actions', items: [
              { label: '建立常驻通道', action: 'startWorker', icon: 'power' },
              { label: '复制诊断', action: 'copyDiag', icon: 'copy' },
            ] },
          ],
        },
        {
          label: '审查',
          children: [
            { type: 'text', text: { $: 'data.reviewTitle' } },
            { type: 'text', text: { $: 'data.reviewText' }, spans: { $: 'data.reviewSpans' } },
            {
              type: 'keyValue',
              items: [
                ['决定', { $: 'data.reviewDecision' }],
                ['风险', { $: 'data.reviewRisk' }],
                ['类别', { $: 'data.reviewCategories' }],
                ['原因', { $: 'data.reviewReason' }],
              ],
            },
            { type: 'list', items: { $: 'data.reviewKeywordItems' } },
            { type: 'callout', text: { $: 'data.pendingText' }, tone: { $: 'data.pendingTone' } },
            {
              type: 'actions',
              items: [
                { label: '允许运行', action: 'allowPending', icon: 'check' },
                { label: '拒绝', action: 'denyPending', icon: 'remove' },
              ],
            },
          ],
        },
        { label: '审计', children: [{ type: 'list', items: { $: 'data.audit' } }] },
        {
          label: '用法',
          children: [
            { type: 'text', text: '1. 在 KernelSU / APatch / Magisk 里给 dsh-go 授权 root。', tone: 'muted' },
            { type: 'text', text: '2. 点「授权 Root」，App 会调用 su 并启动 Root 桥。', tone: 'muted' },
            { type: 'text', text: '3. 模型用 root_exec / root_read / root_write 操作宿主。', tone: 'muted' },
            { type: 'text', text: 'App 的 Root 策略决定是否每次询问；被拒绝的命令不要重试。', tone: 'muted' },
            { type: 'text', text: 'AI 通过直接执行；AI 拒绝时弹窗让你选「允许运行」或拒绝。面板「审查」页签保留原因和关键词高亮。', tone: 'muted' },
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
      run: (scope, event) => {
        const values = event?.value?.values || {}
        const cmd = typeof values['data.cmd'] === 'string' ? values['data.cmd'] : state.cmd
        const timeoutSec = values['data.timeoutSec'] ?? state.timeoutSec
        reviewAndRun(cmd, timeoutSec, scope?.sessionId).catch(() => {})
        return { patch: snapshot(), toast: '正在自动审查…' }
      },
      quick: (scope, event) => {
        const cmd = typeof event?.value?.cmd === 'string' ? event.value.cmd : ''
        reviewAndRun(cmd, state.timeoutSec, scope?.sessionId).catch(() => {})
        return { patch: snapshot(), toast: '正在自动审查…' }
      },
      startWorker: () => {
        ensureWorker().then(() => broadcast()).catch(() => {})
        return { patch: snapshot(), toast: '正在建立常驻通道，请在 App 弹窗里允许' }
      },
      allowPending: () => {
        const pending = state.pending
        if (!pending) return { toast: '没有待确认的操作' }
        state.pending = null
        startRun(pending.cmd, pending.timeoutSec)
        return { patch: snapshot(), toast: '已允许这一次' }
      },
      denyPending: () => {
        if (!state.pending) return { toast: '没有待确认的操作' }
        state.pending = null
        broadcast()
        return { patch: snapshot(), toast: '已拒绝' }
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
    '在 Android 宿主侧以真正的 uid 0 执行一条命令（绕开 proot 容器）。首次使用前，需要用户在 dsh-go 的「真 Root 控制台」点一次「授权 Root」，并在 KernelSU / APatch / Magisk 里给 dsh-go 授权。执行前会先经模型自动安全审查；未放行会弹窗由用户确认。普通 bash 里的 uid 0 是 proot 的假 root；验证真 root 用 `ls /data/adb` 或 `id`。',
  root_status: '查看 dsh-go 宿主 Root 桥的授权状态、确认策略、活跃终端和最近审计。没有副作用。',
  root_read: '以真正的 root 读取 Android 宿主文件。默认返回 UTF-8 文本，二进制返回 base64；可用 offset / maxBytes 分块读取，每次最多 64 KiB。敏感路径会先经审查/确认。',
  root_write: '以真正的 root 写 Android 宿主文件。默认 UTF-8，也可传 base64；单次最多 1 MiB，默认原子写。写入前会先经模型自动安全审查。',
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
      requireReview(exec, 'root_exec')
      const command = typeof args?.command === 'string' ? args.command.trim() : ''
      if (!command) throw new Error('command 必须是非空字符串')
      if (command.length > 8000) throw new Error('command 太长（最多 8000 字）')
      const timeoutMs = clampInt(args.timeoutMs, 100, 120000, 30000)
      const maxOutputBytes = clampInt(args.maxOutputBytes, 1, 262144, 131072)
      const params = { command, timeoutMs, maxOutputBytes }
      if (typeof args.cwd === 'string' && args.cwd.trim()) params.cwd = args.cwd.trim()
      const res = await execRoot(command, {
        timeoutMs,
        maxOutputBytes,
        cwd: params.cwd,
        signal: exec?.signal,
      })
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
        required: [
          'available', 'unlocked', 'authorized', 'bridgeEnabled', 'policy',
          'sessionExpiresAt', 'activePty', 'auditCount', 'error',
        ],
        additionalProperties: false,
      },
      render: (_args, value) => {
        if (!value.available) {
          return [{ type: 'text', text: `Root 不可用：${value.error || 'Root 桥未连接'}` }]
        }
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
        text: clip(
          `${value.path} (${value.encoding}, ${value.bytes} B, eof=${value.eof}${value.isBinary ? ', binary' : ''})\n${value.data}`,
          60000,
        ),
      }],
    },
    timeoutMs: 120000,
    async execute(args, exec) {
      requireReview(exec, 'root_read')
      const path = typeof args?.path === 'string' ? args.path : ''
      if (!path.startsWith('/')) throw new Error('path 必须是绝对路径')
      const params = {
        path,
        offset: clampInt(args.offset, 0, 1_000_000_000, 0),
        maxBytes: clampInt(args.maxBytes, 1, 65536, 65536),
        encoding: ['auto', 'utf8', 'base64'].includes(args.encoding) ? args.encoding : 'auto',
      }
      const res = await readRoot(path, params)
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
      requireReview(exec, 'root_write')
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
      const res = await writeRoot(path, args.data, { offset: params.offset, encoding })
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
      '- 首次使用前若工具报「Root 未授权」，让用户在 dsh-go 的「真 Root 控制台」点「授权 Root」，并在 KernelSU / APatch / Magisk 里给 dsh-go 授权；不要用普通 bash 绕过。',
      '- 普通 bash 的 uid 0 是 proot 的假 root；验证真 root 用 `root_exec` 执行 `ls /data/adb` 或 `id`。',
      '- /data、/system、/vendor、/proc、/sys 等宿主路径用 Root 工具；工作区里的普通文件继续用普通文件工具。',
      '- Root 命令受 App 原生确认策略约束，可能弹确认；被拒绝的命令不要重试或绕过。AI 审查通过后直接执行；若仍弹 Root 确认，说明 App 的 Root 策略是每次询问，让用户在「Root 设置」里改成限时会话。',
      '- Root 命令和写入会先经过插件的自动安全审查：通过才执行，未放行会交给用户确认。用户拒绝后不要换个写法重试。',
    ].join('\n'),
    retirement: '真 Root 工具不再可用，相关说明失效。',
  })
}

export function apply(ctx) {
  ctx.inject(['llm'], (ctx) => {
    llmService = ctx.llm
  })
  ctx.inject(['sessions'], (ctx) => {
    sessionsService = ctx.sessions
  })
  ctx.inject(['tools'], (ctx) => {
    registerTools(ctx)
  })
  registerReviewHook(ctx)
  ctx.inject(['approval'], (ctx) => {
    approvalService = ctx.approval
  })
  ctx.inject(['systemPrompt'], (ctx) => {
    registerPrompt(ctx)
  })
  ctx.inject(['dshGo'], (ctx) => {
    registerUi(ctx)
  })
  ctx.effect(() => () => {
    stopWorker()
  })
}
