// dsh-go 宿主 Root 桥客户端。
// App 解锁 Root 后会把 /var/lib/dsh-app/root/bridge.json（0600）写进容器：
//   { "v": 1, "abstract": "dsh-app.root.<hex>", "tcpPort": null, "token": "..." }
// 协议是换行分隔的 JSON：
//   握手  {"dshRoot":1,"token":"...","client":"dsh-go-model"}
//   应答  {"dshRoot":1,"ok":true}
//   调用  {"id":1,"method":"root.status","params":{}}
//   结果  {"id":1,"result":{...}} 或 {"id":1,"error":{"code":"...","message":"..."}}
import fs from 'node:fs'
import net from 'node:net'

export const CONFIG_PATH = '/var/lib/dsh-app/root/bridge.json'
const CLIENT = 'dsh-go-model'
const MAX_LINE = 4 * 1024 * 1024

export class RootBridgeError extends Error {
  constructor(code, message) {
    super(message || code)
    this.name = 'RootBridgeError'
    this.code = code
  }
}

const MESSAGES = {
  rootPluginRequired: 'Root 未解锁：确认本插件已启用，并在面板点「授权 Root」。',
  bridgeDisabled: 'Root 桥未开启：点「授权 Root」，或在「Root 设置」里打开桥接。',
  denied: '这次 Root 请求被用户拒绝。',
  cancelled: 'Root 请求已取消。',
  timeout: '等待 Root 确认超时。',
  locked: '设备处于锁屏，Root 请求被拒绝。',
  unauthorized: 'Root 桥握手失败，令牌可能已更新，刷新后再试。',
  unavailable: 'Root 桥暂时不可用。',
  invalid: '命令或参数不被接受（可能包含不支持的字符）。',
  payloadTooLarge: '数据超过 1 MiB 上限。',
  blockedDevice: '不允许操作块设备。',
  protectedPath: '这个路径受保护，不能操作。',
  notFound: '路径不存在。',
  permissionDenied: '权限不足。',
  isDirectory: '目标是一个目录。',
  notDirectory: '目标不是目录。',
  tooLarge: '内容太大。',
  busy: 'Root 服务正忙，稍后再试。',
}

export function describeError(code, fallback) {
  return MESSAGES[code] || fallback || code || 'Root 操作失败'
}

/** 读取当前 Root 桥配置；不存在或格式不对时返回 null。 */
export function readBridgeConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8')
    const cfg = JSON.parse(raw)
    if (!cfg || typeof cfg !== 'object') return null
    if (typeof cfg.token !== 'string' || cfg.token.length === 0) return null
    return cfg
  } catch {
    return null
  }
}

function targetsOf(cfg) {
  const list = []
  if (typeof cfg.abstract === 'string' && cfg.abstract.length > 0) {
    list.push({ path: '\0' + cfg.abstract })
  }
  if (Number.isInteger(cfg.tcpPort) && cfg.tcpPort > 0) {
    list.push({ host: '127.0.0.1', port: cfg.tcpPort })
  }
  return list
}

function connectOne(target, timeoutMs) {
  return new Promise((resolve, reject) => {
    let sock
    try {
      sock = net.connect(target)
    } catch (error) {
      reject(error)
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { sock.destroy() } catch {}
      reject(new RootBridgeError('unavailable', '连接 Root 桥超时。'))
    }, Math.min(Math.max(300, timeoutMs), 5000))
    timer.unref?.()
    sock.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(sock)
    })
    sock.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
  })
}

async function connectBridge(cfg, timeoutMs) {
  const list = targetsOf(cfg)
  if (list.length === 0) {
    throw new RootBridgeError('unavailable', 'Root 桥配置里没有可用地址，点「授权 Root」重新启动。')
  }
  let last = null
  for (const target of list) {
    try {
      return await connectOne(target, timeoutMs)
    } catch (error) {
      last = error
    }
  }
  const reason = last?.code === 'ECONNREFUSED' || last?.code === 'ENOENT'
    ? 'Root 桥没有在监听'
    : (last?.message || '连接失败')
  throw new RootBridgeError('unavailable', `连不上 Root 桥：${reason}。在面板点「授权 Root」或「刷新」。`)
}

class LineReader {
  constructor(sock) {
    this.sock = sock
    this.buf = ''
    this.lines = []
    this.waiters = []
    this.error = null
    sock.setEncoding('utf8')
    sock.on('data', (chunk) => {
      this.buf += chunk
      if (this.buf.length > MAX_LINE) {
        this.fail(new Error('Root 桥返回的数据过大'))
        return
      }
      let at
      while ((at = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, at)
        this.buf = this.buf.slice(at + 1)
        const waiter = this.waiters.shift()
        if (waiter) waiter.resolve(line)
        else this.lines.push(line)
      }
    })
    sock.on('error', (error) => this.fail(error))
    sock.on('close', () => this.fail(new Error('Root 桥连接已关闭')))
  }

  fail(error) {
    if (this.error) return
    this.error = error
    while (this.waiters.length > 0) this.waiters.shift().reject(error)
  }

  next() {
    if (this.lines.length > 0) return Promise.resolve(this.lines.shift())
    if (this.error) return Promise.reject(this.error)
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }
}

/**
 * 调一次 Root 桥。method 例如 root.status / root.exec / root.fs.read。
 * opts.timeoutMs 是整次等待上限；opts.signal 取消时会通知 App 取消正在跑的任务。
 */
export async function rootCall(method, params = {}, opts = {}) {
  const cfg = readBridgeConfig()
  if (!cfg) {
    throw new RootBridgeError(
      'unavailable',
      'Root 桥还没启动：在「真 Root 控制台」点「授权 Root」，让 App 调用系统 root 授权并启动桥。',
    )
  }
  const timeoutMs = Math.max(1000, Math.trunc(Number(opts.timeoutMs) || 30000))
  const signal = opts.signal
  if (signal?.aborted) throw new RootBridgeError('cancelled', describeError('cancelled'))

  const sock = await connectBridge(cfg, Math.min(timeoutMs, 5000))
  const reader = new LineReader(sock)
  const reqId = 1
  let settled = false
  let timer = null
  let onAbort = null

  const cleanup = () => {
    if (timer) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener?.('abort', onAbort)
    try { sock.destroy() } catch {}
  }

  return new Promise((resolve, reject) => {
    const done = (error, value) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(value)
    }
    const fail = (error) => {
      if (error instanceof RootBridgeError) done(error)
      else done(new RootBridgeError('unavailable', String(error?.message || error)))
    }
    const cancelRemote = () => {
      try {
        sock.write(JSON.stringify({ id: reqId, method: 'root.cancel', params: { id: reqId } }) + '\n')
      } catch {}
    }

    timer = setTimeout(() => {
      cancelRemote()
      done(new RootBridgeError('timeout', `等待 Root 桥超过 ${Math.round(timeoutMs / 1000)} 秒`))
    }, timeoutMs)
    timer.unref?.()

    if (signal) {
      onAbort = () => {
        cancelRemote()
        done(new RootBridgeError('cancelled', describeError('cancelled')))
      }
      signal.addEventListener?.('abort', onAbort, { once: true })
    }

    ;(async () => {
      try {
        sock.write(JSON.stringify({ dshRoot: 1, token: cfg.token, client: CLIENT }) + '\n')
        let ack = null
        for (let i = 0; i < 16; i++) {
          const line = (await reader.next()).trim()
          if (!line) continue
          let msg
          try { msg = JSON.parse(line) } catch { continue }
          if (msg && msg.dshRoot === 1) { ack = msg; break }
        }
        if (!ack || ack.ok !== true) {
          throw new RootBridgeError('unauthorized', describeError('unauthorized'))
        }
        sock.write(JSON.stringify({ id: reqId, method, params }) + '\n')
        for (let i = 0; i < 100000; i++) {
          const line = (await reader.next()).trim()
          if (!line) continue
          let msg
          try { msg = JSON.parse(line) } catch { continue }
          if (!msg || msg.id !== reqId) continue
          if (msg.error) {
            const code = String(msg.error.code || 'unavailable')
            throw new RootBridgeError(code, describeError(code, msg.error.message))
          }
          done(null, msg.result ?? {})
          return
        }
        throw new RootBridgeError('unavailable', 'Root 桥没有返回结果。')
      } catch (error) {
        fail(error)
      }
    })()
  })
}
