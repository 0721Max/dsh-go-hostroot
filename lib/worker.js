// 常驻 Root 通道：插件首次拿到 App 授权后，用一次 root.exec 拉起一个监听
// 127.0.0.1 的 root worker（token + 端口只在内存里），之后所有命令/读写都走它，
// 不再受 App 的 15 分钟限时会话限制。
// 生命周期：引擎重启（/tmp/dsh-web.pid 变化）或插件卸载（stop 文件）时自动退出。
import fs from 'node:fs'
import net from 'node:net'
import crypto from 'node:crypto'
import { rootCall } from './root-bridge.js'

const HANDLER = '/tmp/.dsh-root-handler.sh'
const SUPERVISOR = '/tmp/.dsh-root-supervisor.sh'
const STOP = '/tmp/.dsh-root-stop'

const state = {
  port: 0,
  token: '',
  ready: false,
  starting: null,
  lastUsed: 0,
}

const HANDLER_SCRIPT = `#!/system/bin/sh
TOKEN="$1"
IFS= read -r t || exit 1
[ "$t" = "$TOKEN" ] || exit 1
IFS= read -r mode || exit 1
case "$mode" in
  ping)
    printf 'pong\\n'
    ;;
  exec)
    IFS= read -r tmo || tmo=30
    IFS= read -r maxb || maxb=262144
    IFS= read -r b64 || exit 1
    cmd=$(printf '%s' "$b64" | base64 -d)
    out=/data/local/tmp/.dshw.$$.out
    err=/data/local/tmp/.dshw.$$.err
    timeout "$tmo" /system/bin/sh -c "$cmd" > "$out" 2>"$err"
    code=$?
    timed=0
    [ "$code" = "124" ] && timed=1
    trunc=0
    sz=$(wc -c < "$out" 2>/dev/null)
    [ -n "$sz" ] && [ "$sz" -gt "$maxb" ] && trunc=1
    printf '%s %s %s\\n' "$code" "$timed" "$trunc"
    head -c "$maxb" "$out" 2>/dev/null | base64 -w0; printf '\\n'
    head -c "$maxb" "$err" 2>/dev/null | base64 -w0; printf '\\n'
    rm -f "$out" "$err"
    ;;
  read)
    IFS= read -r b64path || exit 1
    IFS= read -r offset || offset=0
    IFS= read -r maxb || maxb=65536
    path=$(printf '%s' "$b64path" | base64 -d)
    out=/data/local/tmp/.dshw.$$.out
    dd if="$path" bs=1 skip="$offset" count="$maxb" 2>/dev/null | base64 -w0 > "$out"
    printf '0\\n'
    cat "$out"; printf '\\n'
    rm -f "$out"
    ;;
  write)
    IFS= read -r b64path || exit 1
    IFS= read -r offset || offset=0
    IFS= read -r b64data || exit 1
    path=$(printf '%s' "$b64path" | base64 -d)
    tmp=/data/local/tmp/.dshw.$$.data
    printf '%s' "$b64data" | base64 -d > "$tmp"
    bytes=$(wc -c < "$tmp" 2>/dev/null)
    if [ "$offset" = "0" ]; then
      d=$(dirname "$path")
      [ -d "$d" ] || mkdir -p "$d" 2>/dev/null
      ok=0
      mv -f "$tmp" "$path" 2>/dev/null && ok=1
      [ "$ok" = "1" ] || { cat "$tmp" > "$path" 2>/dev/null && ok=1; }
      rm -f "$tmp"
      [ "$ok" = "1" ] || { printf '1\n0\n'; exit 0; }
    else
      dd if="$tmp" of="$path" bs=1 seek="$offset" conv=notrunc 2>/dev/null
      code=$?
      rm -f "$tmp"
      [ "$code" = "0" ] || { printf '1\\n0\\n'; exit 0; }
    fi
    printf '0\\n%s\\n' "$bytes"
    ;;
  *)
    printf '2\\n\\n'
    ;;
esac
`

const SUPERVISOR_SCRIPT = `#!/system/bin/sh
R="$1"; TOKEN="$2"; PORT="$3"; PIDFILE="$4"
STOP="$R/tmp/.dsh-root-stop"
rm -f "$STOP"
nc -s 127.0.0.1 -L -p "$PORT" /system/bin/sh "$R/tmp/.dsh-root-handler.sh" "$TOKEN" >/dev/null 2>&1 &
NCPID=$!
while true; do
  [ -f "$STOP" ] && break
  PID=$(cat "$PIDFILE" 2>/dev/null)
  if [ -z "$PID" ] || ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 3
done
kill "$NCPID" 2>/dev/null
pkill -f "nc -s 127.0.0.1 -L -p $PORT" 2>/dev/null
exit 0
`

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.once('listening', () => s.close(() => resolve(true)))
    try { s.listen(port, '127.0.0.1') } catch { resolve(false) }
  })
}

function readAll(port, token, lines, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    const chunks = []
    let done = false
    const finish = (err, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { sock.destroy() } catch {}
      if (err) reject(err)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error('worker 超时')), timeoutMs)
    timer.unref?.()
    sock.on('connect', () => {
      sock.write(token + '\n' + lines.join('\n') + '\n')
    })
    sock.on('data', (d) => chunks.push(d))
    sock.on('error', (e) => finish(e))
    sock.on('close', () => finish(null, Buffer.concat(chunks).toString('utf8')))
  })
}

function parseExec(raw) {
  const lines = String(raw).split('\n')
  const head = (lines[0] || '').trim().split(/\s+/)
  const code = Number.parseInt(head[0], 10)
  const timedOut = head[1] === '1'
  const truncated = head[2] === '1'
  let stdout = ''
  let stderr = ''
  try { stdout = Buffer.from(lines[1] || '', 'base64').toString('utf8') } catch {}
  try { stderr = Buffer.from(lines[2] || '', 'base64').toString('utf8') } catch {}
  return {
    exitCode: Number.isFinite(code) ? code : -1,
    stdout,
    stderr,
    truncated,
    timedOut,
  }
}

export function workerReady() {
  return state.ready
}

export async function ensureWorker() {
  if (state.ready) return true
  if (state.starting) return state.starting
  state.starting = (async () => {
    try {
      fs.writeFileSync(HANDLER, HANDLER_SCRIPT, { mode: 0o755 })
      fs.writeFileSync(SUPERVISOR, SUPERVISOR_SCRIPT, { mode: 0o755 })
      try { fs.rmSync(STOP, { force: true }) } catch {}
      let port = 0
      for (let i = 0; i < 20; i++) {
        const p = 40000 + crypto.randomInt(0, 12000)
        if (await portFree(p)) { port = p; break }
      }
      if (!port) return false
      const token = crypto.randomBytes(24).toString('hex')
      const start = [
        'R=$(for d in /data/user/0/*/files/runtime/rootfs; do [ -f "$d/tmp/.dsh-root-handler.sh" ] && echo "$d" && break; done)',
        '[ -n "$R" ] || exit 3',
        'rm -f "$R/tmp/.dsh-root-stop"',
        `setsid sh "$R/tmp/.dsh-root-supervisor.sh" "$R" "${token}" "${port}" "$R/tmp/dsh-web.pid" >/dev/null 2>&1 &`,
        'echo started',
      ].join('; ')
      await rootCall('root.exec', { command: start, timeoutMs: 10000, maxOutputBytes: 1024 }, { timeoutMs: 60000 })
      for (let i = 0; i < 30; i++) {
        try {
          const pong = await readAll(port, token, ['ping'], 1500)
          if (pong.trim() === 'pong') {
            state.port = port
            state.token = token
            state.ready = true
            state.lastUsed = Date.now()
            return true
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 150))
      }
      return false
    } catch {
      return false
    } finally {
      state.starting = null
    }
  })()
  return state.starting
}

export async function workerExec(command, opts = {}) {
  if (!(await ensureWorker())) throw new Error('worker 未就绪')
  const timeoutMs = Math.max(1000, Math.trunc(Number(opts.timeoutMs) || 30000))
  const maxOutputBytes = Math.max(1024, Math.trunc(Number(opts.maxOutputBytes) || 131072))
  const raw = await readAll(
    state.port,
    state.token,
    ['exec', String(Math.ceil(timeoutMs / 1000)), String(maxOutputBytes), Buffer.from(command, 'utf8').toString('base64')],
    timeoutMs + 8000,
  )
  state.lastUsed = Date.now()
  return parseExec(raw)
}

export async function workerRead(path, opts = {}) {
  if (!(await ensureWorker())) throw new Error('worker 未就绪')
  const raw = await readAll(
    state.port,
    state.token,
    [
      'read',
      Buffer.from(String(path), 'utf8').toString('base64'),
      String(Math.max(0, Math.trunc(Number(opts.offset) || 0))),
      String(Math.max(1, Math.trunc(Number(opts.maxBytes) || 65536))),
    ],
    20000,
  )
  const lines = String(raw).split('\n')
  const data = Buffer.from(lines[1] || '', 'base64')
  return data
}

export async function workerWrite(path, data, opts = {}) {
  if (!(await ensureWorker())) throw new Error('worker 未就绪')
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
  const raw = await readAll(
    state.port,
    state.token,
    [
      'write',
      Buffer.from(String(path), 'utf8').toString('base64'),
      String(Math.max(0, Math.trunc(Number(opts.offset) || 0))),
      buf.toString('base64'),
    ],
    30000,
  )
  const lines = String(raw).split('\n')
  const code = Number.parseInt((lines[0] || '').trim(), 10)
  if (code !== 0) throw new Error('worker 写入失败')
  return Number.parseInt((lines[1] || '0').trim(), 10) || 0
}

export function stopWorker() {
  try { fs.writeFileSync(STOP, '1') } catch {}
  state.ready = false
  state.port = 0
  state.token = ''
}
