// stdio MCP server shared with external agent backends (Claude / Codex / …).
// Tools mirror the built-in root_exec / root_status / root_read / root_write.
import readline from 'node:readline'
import { rootCall } from '../lib/root-bridge.js'

const VERSION = '0.1.0'
const PROTOCOL = '2025-06-18'

const TOOLS = [
  {
    name: 'root_exec',
    description: '在 Android 宿主侧以真正的 uid 0 执行一条命令（绕开 proot 容器）。需要 dsh-go 已授权 Root。命令由 App 原生确认策略把关。',
    inputSchema: {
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
  },
  {
    name: 'root_status',
    description: '查看 dsh-go 宿主 Root 桥的授权状态、确认策略、活跃终端和最近审计。没有副作用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'root_read',
    description: '以真正的 root 读取 Android 宿主文件。默认 UTF-8，二进制返回 base64；可用 offset / maxBytes 分块，每次最多 64 KiB。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Android 宿主上的绝对路径。' },
        offset: { type: 'integer', description: '起始字节偏移，默认 0。' },
        maxBytes: { type: 'integer', description: '最多读取字节数，默认 65536，最大 65536。' },
        encoding: { type: 'string', enum: ['auto', 'utf8', 'base64'], description: '编码方式。' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'root_write',
    description: '以真正的 root 写 Android 宿主文件。默认 UTF-8，也可传 base64；单次最多 1 MiB，默认原子写。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Android 宿主上的绝对路径。' },
        data: { type: 'string', description: '要写入的内容；encoding=base64 时传 base64。' },
        encoding: { type: 'string', enum: ['utf8', 'base64'], description: '编码方式。' },
        offset: { type: 'integer', description: '写入偏移，默认 0。' },
      },
      required: ['path', 'data'],
      additionalProperties: false,
    },
  },
]

function clampInt(value, lo, hi, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}

function text(value) {
  return { content: [{ type: 'text', text: String(value) }] }
}

async function callTool(name, args = {}) {
  if (name === 'root_exec') {
    const command = typeof args.command === 'string' ? args.command.trim() : ''
    if (!command) throw new Error('command 必须是非空字符串')
    const timeoutMs = clampInt(args.timeoutMs, 100, 120000, 30000)
    const maxOutputBytes = clampInt(args.maxOutputBytes, 1, 262144, 131072)
    const params = { command, timeoutMs, maxOutputBytes }
    if (typeof args.cwd === 'string' && args.cwd.trim()) params.cwd = args.cwd.trim()
    const res = await rootCall('root.exec', params, { timeoutMs: timeoutMs + 60000 })
    const flags = []
    if (res.timedOut) flags.push('超时')
    if (res.truncated) flags.push('输出截断')
    const head = `exit ${Number.isFinite(res.exitCode) ? res.exitCode : -1}${flags.length > 0 ? `（${flags.join('，')}）` : ''}`
    return text([head, String(res.stdout ?? ''), res.stderr ? `[stderr]\n${res.stderr}` : ''].filter((x) => x !== '').join('\n'))
  }
  if (name === 'root_status') {
    const s = await rootCall('root.status', {}, { timeoutMs: 5000 })
    return text([
      `unlocked=${s.unlocked === true} authorized=${s.authorized === true} bridge=${s.bridgeEnabled === true}`,
      `policy=${s.policy || '—'} activePty=${Number(s.activePty || 0)} audit=${Array.isArray(s.audit) ? s.audit.length : 0}`,
    ].join('\n'))
  }
  if (name === 'root_read') {
    const path = typeof args.path === 'string' ? args.path : ''
    if (!path.startsWith('/')) throw new Error('path 必须是绝对路径')
    const res = await rootCall('root.fs.read', {
      path,
      offset: clampInt(args.offset, 0, 1_000_000_000, 0),
      maxBytes: clampInt(args.maxBytes, 1, 65536, 65536),
      encoding: ['auto', 'utf8', 'base64'].includes(args.encoding) ? args.encoding : 'auto',
    }, { timeoutMs: 60000 })
    return text(`${res.path} (${res.encoding}, ${res.bytes} B, eof=${res.eof === true}${res.isBinary ? ', binary' : ''})\n${res.data}`)
  }
  if (name === 'root_write') {
    const path = typeof args.path === 'string' ? args.path : ''
    if (!path.startsWith('/')) throw new Error('path 必须是绝对路径')
    if (typeof args.data !== 'string') throw new Error('data 必须是字符串')
    const res = await rootCall('root.fs.write', {
      path,
      data: args.data,
      encoding: args.encoding === 'base64' ? 'base64' : 'utf8',
      offset: clampInt(args.offset, 0, 1_000_000_000, 0),
    }, { timeoutMs: 60000 })
    return text(`已写入 ${res.bytesWritten} 字节 → ${res.path}`)
  }
  throw new Error(`未知工具：${name}`)
}

function send(msg) {
  try {
    process.stdout.write(JSON.stringify(msg) + '\n')
  } catch {}
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return
  if (msg.id === undefined) return
  const { id, method, params } = msg
  try {
    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' && params.protocolVersion
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested || PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: 'hostroot', version: VERSION },
        },
      })
      return
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    }
    if (method === 'resources/list') {
      send({ jsonrpc: '2.0', id, result: { resources: [] } })
      return
    }
    if (method === 'prompts/list') {
      send({ jsonrpc: '2.0', id, result: { prompts: [] } })
      return
    }
    if (method === 'tools/call') {
      const name = params?.name
      if (typeof name !== 'string' || !name) {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call needs a tool name' } })
        return
      }
      try {
        const result = await callTool(name, params?.arguments ?? {})
        send({ jsonrpc: '2.0', id, result })
      } catch (error) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: String(error?.message || error) }],
            isError: true,
          },
        })
      }
      return
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  } catch (error) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error?.message || error) } })
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let queue = Promise.resolve()
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }
  queue = queue.then(() => handle(msg)).catch(() => {})
})
rl.on('close', () => {
  queue.finally(() => process.exit(0))
})
