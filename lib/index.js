// 网页版插件（单文件 + 中英双语文案）。
// 行为：关着→点「开关网页」= 起后端 + 立刻叫出浏览器（先看过渡页）；开着→点 = 关后端。
// 状态来自真实进程与 ready 文件；无循环定时器。
import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync, openSync, statSync, watch } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'

export const name = 'dsh-go-device-web'

const DIR = dirname(fileURLToPath(import.meta.url))
const RUN = join(DIR, '..', 'run')
const BASE_PORT = 3081            // 从 dsh-go 的 3080 之后开始
let PORTS = { host: BASE_PORT, https: BASE_PORT + 1, plain: BASE_PORT + 2 }

try {
  const saved = JSON.parse(readFileSync(join(RUN, 'ports.json'), 'utf8'))
  if (saved && Number(saved.host) > 0) PORTS = { host: Number(saved.host), https: Number(saved.https), plain: Number(saved.plain) }
} catch {}

const urlHttps = () => `https://127.0.0.1:${PORTS.https}/`
const urlPlain = () => `http://127.0.0.1:${PORTS.plain}/`

function savePorts() { try { ensure(); writeFileSync(join(RUN, 'ports.json'), JSON.stringify(PORTS)) } catch {} }

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port, '127.0.0.1')
  })
}

/** 从 BASE_PORT 起逐个往后试，挑出三个连续可用的端口（主机 / https 代理 / 明文代理）。 */
async function pickPorts() {
  let p = BASE_PORT
  const take = async () => {
    while (p < BASE_PORT + 500) {
      if (await isPortFree(p)) { const hit = p; p += 1; return hit }
      p += 1
    }
    throw new Error('no free port')
  }
  const host = await take()
  const httpsPort = await take()
  const plain = await take()
  PORTS = { host, https: httpsPort, plain }
  savePorts()
  return PORTS
}
const HOST_CONF = join(RUN, 'default-preset.patch.yml')
const DSH_BIN = '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'

// ---------- 本机自签证书 ----------
// 不随包发布私钥：首次启动现场签一对，落在 App 私有目录（chmod 有效）；
// 那里写不进去才退回插件自己的 run/tls（在共享存储上权限锁不住，但至少能用）。
const TLS_HOME = process.env.DSH_HOME || '/root/.dsh'
const TLS_DIR = join(TLS_HOME, 'dsh-go', 'device-web-tls')
const TLS_FALLBACK_DIR = join(RUN, 'tls')
const TLS_DAYS = 397          // iOS Safari 对叶子证书的上限是 398 天，留一天余量
const OPENSSL = '/usr/bin/openssl'

const tlsPair = (dir) => ({ cert: join(dir, 'server.crt'), key: join(dir, 'server.key') })

/** 已有证书且至少还有 7 天有效期，就直接复用。 */
function tlsReady(dir) {
  const { cert, key } = tlsPair(dir)
  if (!existsSync(cert) || !existsSync(key)) return false
  try {
    execFileSync(OPENSSL, ['x509', '-in', cert, '-noout', '-checkend', String(7 * 86400)], { stdio: 'ignore', timeout: 5000 })
    return true
  } catch { return false }
}

/** 在 dir 里复用或签发；失败返回 null。 */
function issueIn(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { chmodSync(dir, 0o700) } catch {}
    if (tlsReady(dir)) return tlsPair(dir)
    const { cert, key } = tlsPair(dir)
    execFileSync(OPENSSL, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', key, '-out', cert, '-days', String(TLS_DAYS),
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore', timeout: 20000 })
    try { chmodSync(key, 0o600) } catch {}
    return tlsReady(dir) ? tlsPair(dir) : null
  } catch { return null }
}

/** 私有目录优先，退而求其次用 run/tls；都失败返回 null（只开明文入口）。 */
function ensureTls() { return issueIn(TLS_DIR) || issueIn(TLS_FALLBACK_DIR) }

try { writeFileSync(join(RUN, 'reload-marker'), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), rev: 'i18n-v1' })) } catch {}

// ---------- 文案 ----------
const STR = {
  runningState: { zh: '运行中', en: 'Running' },
  startingState: { zh: '启动中', en: 'Starting' },
  stoppedState: { zh: '已停', en: 'Stopped' },
  stripRunning: { zh: '网页 运行中', en: 'Web on' },
  stripStarting: { zh: '网页 启动中', en: 'Web starting' },
  stripStopped: { zh: '网页 已停', en: 'Web off' },
  calloutRunning: { zh: '正在运行：{{url}}', en: 'Running at {{url}}' },
  calloutStarting: { zh: '正在启动，稍等几秒', en: 'Starting, a few seconds' },
  calloutStopped: { zh: '没有在运行，点下面「启动」', en: 'Not running — tap Start' },
  kStatus: { zh: '状态', en: 'State' },
  kHttps: { zh: '地址（https）', en: 'Address (https)' },
  kPlain: { zh: '地址（明文）', en: 'Address (plain)' },
  kHostPort: { zh: '主机端口', en: 'Host port' },
  kProxyPort: { zh: '代理端口', en: 'Proxy port' },
  kPlainPort: { zh: '明文端口', en: 'Plain port' },
  kHostPid: { zh: '主机进程', en: 'Host pid' },
  kProxyPid: { zh: '代理进程', en: 'Proxy pid' },
  kMemory: { zh: '内存', en: 'Memory' },
  kUptime: { zh: '已运行', en: 'Uptime' },
  kDsh: { zh: 'DSH 版本', en: 'DSH version' },
  kPreset: { zh: '预设', en: 'Preset' },
  kLogs: { zh: '日志目录', en: 'Log directory' },
  exited: { zh: '（已退）', en: ' (exited)' },
  minutes: { zh: '{{n}} 分钟', en: '{{n}} min' },
  emptyLog: { zh: '（空）', en: '(empty)' },
  lockNote: { zh: '网页里请新建会话；这条对话被 App 持有会话锁，在网页打开会被拒绝。', en: 'Create a new session in the web UI; this one is locked by the app.' },
  tlsNote: { zh: 'https 会跳浏览器；若弹“不安全”，点「高级 → 继续前往」。明文地址无需证书，可存书签。', en: 'https opens the browser; on the warning tap Advanced → Proceed. The plain address needs no certificate.' },
  btnStart: { zh: '启动', en: 'Start' },
  btnOpen: { zh: '打开网页版', en: 'Open web' },
  btnCopyPlain: { zh: '复制明文地址', en: 'Copy plain URL' },
  btnStop: { zh: '停止', en: 'Stop' },
  btnRefresh: { zh: '刷新', en: 'Refresh' },
  toastClosed: { zh: '网页已关闭', en: 'Web closed' },
  toastStarting: { zh: '正在启动网页后端…', en: 'Starting web backend…' },
  toastCopied: { zh: '明文地址已复制', en: 'Plain address copied' },
  toastNotRunning: { zh: '还没启动，先点启动', en: 'Not running yet' },
  toastFail: { zh: '打开失败：', en: 'Failed: ' },
  toastUnknown: { zh: '未知原因', en: 'unknown error' },
}

const isEn = (locale) => String(locale || '').startsWith('en')
function T(locale, key, vars) {
  const entry = STR[key]
  let text = entry ? (isEn(locale) ? entry.en : entry.zh) : key
  if (vars) for (const [k, v] of Object.entries(vars)) text = text.replace(`{{${k}}}`, String(v))
  return text
}

const PRESET_NAMES = {
  standard: { zh: '标准模式', en: 'Standard' },
  ptc: { zh: 'PTC 模式', en: 'PTC' },
  minimal: { zh: '轻量模式', en: 'Minimal' },
  cordis: { zh: '创造模式', en: 'Creator' },
  'official-ptc': { zh: '官方ptc模式', en: 'Official PTC' },
  'dsh-go-companion': { zh: '伙伴', en: 'Companion' },
  'dsh-go-companion-full': { zh: '伙伴·完整', en: 'Companion · full' },
  'dsh-go-diagnostics': { zh: '诊断', en: 'Diagnostics' },
}
const presetLabel = (id, locale) => (PRESET_NAMES[id] ? (isEn(locale) ? PRESET_NAMES[id].en : PRESET_NAMES[id].zh) : id)

// ---------- 状态 ----------
const stateListeners = new Set()
// 面板要跟着真实状态走：动作里返回 refresh 效果负责“点完立刻重画”，
// 迟到的变化（进程就绪 / 退出 / 开关位）由 notify() 与 run/ 的文件事件补一次 —— 不用计时器。
const PANEL_IDS = ['p-features', 'p-chat']
const panelScopes = new Map()
let panelsApi = null
function refreshPanels() {
  if (!panelsApi) return
  for (const id of PANEL_IDS) {
    const scope = panelScopes.get(id)
    if (!scope) continue
    try { panelsApi.refresh(id, scope) } catch {}
  }
}
function notify() { for (const fn of stateListeners) { try { fn() } catch {} } ; refreshPanels() }
export function setStateListener(fn) {
  if (typeof fn !== 'function') { stateListeners.clear(); return () => {} }
  stateListeners.add(fn)
  return () => stateListeners.delete(fn)
}

const ensure = () => { if (!existsSync(RUN)) mkdirSync(RUN, { recursive: true }) }
const readPid = (n) => { try { const v = Number(readFileSync(join(RUN, n), 'utf8').trim()); return Number.isFinite(v) && v > 0 ? v : null } catch { return null } }
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch { return false } }
const rssMb = (pid) => { try { const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8')); return m ? Math.round(Number(m[1]) / 1024) : null } catch { return null } }
const tail = (f) => { try { return readFileSync(f, 'utf8').trim().split('\n').slice(-1)[0].slice(0, 150) } catch { return '' } }
const size = (f) => { try { return statSync(f).size } catch { return null } }
const enabledFlag = () => { try { return readFileSync(join(RUN, 'enabled'), 'utf8').trim() === '1' } catch { return false } }

export function statusSync() {
  const hostPid = readPid('host.pid')
  const proxyPid = readPid('proxy.pid')
  const host = alive(hostPid)
  const proxy = alive(proxyPid)
  const ready = existsSync(join(RUN, 'ready'))
  const enabledRaw = enabledFlag()
  const enabled = enabledRaw && (host || proxy) // 进程全没了就不再算“启动中”
  return { hostPid, proxyPid, host, proxy, ready, running: host && proxy && ready, enabled, url: urlHttps(), plainUrl: urlPlain(), hostPort: PORTS.host, proxyPort: PORTS.https, plainPort: PORTS.plain }
}

const probe = (port, secure = false) => new Promise((resolve) => {
  const mod = secure ? https : http
  const req = mod.get({ host: '127.0.0.1', port, path: '/', timeout: 1200, rejectUnauthorized: false }, (res) => { res.resume(); resolve(res.statusCode || 0) })
  req.on('error', () => resolve(0))
  req.on('timeout', () => { req.destroy(); resolve(0) })
})

function killForeign() {
  const own = new Set([readPid('host.pid'), readPid('proxy.pid')].filter(Boolean))
  let entries = []
  try { entries = readdirSync('/proc') } catch { return }
  for (const n of entries) {
    if (!/^\d+$/.test(n)) continue
    const pid = Number(n)
    if (own.has(pid) || pid === process.pid || pid === process.ppid) continue
    let argv = []
    try { argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) } catch { continue }
    if (argv.length < 2) continue
    const isProxy = argv[1].endsWith('/noauth-proxy.cjs')
    const isHost = argv[1].endsWith('/dsh/lib/bin.js') && argv.includes('--port') && argv[argv.indexOf('--port') + 1] === String(PORTS.host)
    if (isProxy || isHost) { try { process.kill(pid, 'SIGKILL') } catch {} }
  }
}

function spawnHost() {
  ensure()
  const out = openSync(join(RUN, 'host.log'), 'w')
  const env = {
    ...process.env,
    DSH_HOME: process.env.DSH_HOME || '/root/.dsh',
    NODE_OPTIONS: '--dns-result-order=ipv4first --max-old-space-size=2048 --import=/opt/dsh-go/direct/proot-dns.mjs',
    UV_USE_IO_URING: '0',
    NO_COLOR: '1',
    TZ: 'Asia/Shanghai',
  }
  // 不传默认预设补丁：预设跟随 profile 里的设置
  const child = spawn(process.execPath, [DSH_BIN, 'web', '--host', '127.0.0.1', '--port', String(PORTS.host), '--no-open'], { env, detached: true, stdio: ['ignore', out, out] })
  child.on('exit', () => {
    // 没就绪就退出（启动失败/被外部杀掉）：清掉 enabled 标记，避免界面永远停在“启动中”
    try { if (!existsSync(join(RUN, 'ready'))) writeFileSync(join(RUN, 'enabled'), '0') } catch {}
    notify()
  })
  child.unref()
  writeFileSync(join(RUN, 'host.pid'), String(child.pid))
  writeFileSync(join(RUN, 'started.json'), JSON.stringify({ at: Date.now() }))
  return child.pid
}

function spawnProxy() {
  ensure()
  try { unlinkSync(join(RUN, 'ready')) } catch {}
  const out = openSync(join(RUN, 'proxy.log'), 'w')
  const tls = ensureTls()
  const child = spawn(process.execPath, [join(DIR, 'noauth-proxy.cjs')], {
    env: {
      ...process.env,
      UPSTREAM_PORT: String(PORTS.host),
      PROXY_PORT: String(PORTS.https),
      PROXY_HTTP_PORT: String(PORTS.plain),
      // 生成失败就不传：代理会只开明文入口
      ...(tls ? { TLS_CERT: tls.cert, TLS_KEY: tls.key } : {}),
      HOST_LOG: join(RUN, 'host.log'),
      COOKIE_FILE: join(RUN, 'cookie.txt'),
      READY_FILE: join(RUN, 'ready'),
    },
    detached: true,
    stdio: ['ignore', out, out],
  })
  child.on('exit', () => {
    // 没就绪就退出（启动失败/被外部杀掉）：清掉 enabled 标记，避免界面永远停在“启动中”
    try { if (!existsSync(join(RUN, 'ready'))) writeFileSync(join(RUN, 'enabled'), '0') } catch {}
    notify()
  })
  child.unref()
  writeFileSync(join(RUN, 'proxy.pid'), String(child.pid))
  return child.pid
}

export async function open() {
  killForeign()
  let cur = statusSync()
  if (!cur.host && !cur.proxy) { try { await pickPorts() } catch {} ; cur = statusSync() }
  if (!cur.proxy) { spawnProxy(); for (let i = 0; i < 20; i += 1) { if (await probe(PORTS.https, true)) break; await new Promise((r) => setTimeout(r, 100)) } }
  if (!cur.host) spawnHost()
  writeFileSync(join(RUN, 'enabled'), '1')
  notify()
  return { ok: true, url: urlHttps(), plainUrl: urlPlain(), ...statusSync() }
}

export function stop() {
  try { unlinkSync(join(RUN, 'ready')) } catch {}
  const s = statusSync()
  for (const pid of [s.proxyPid, s.hostPid]) { if (alive(pid)) { try { process.kill(pid) } catch {} } }
  try { writeFileSync(join(RUN, 'enabled'), '0') } catch {}
  notify()
  return statusSync()
}

function autoStartIfEnabled() { try { if (enabledFlag() && !statusSync().running) open().catch(() => {}) } catch {} }

function currentPreset() {
  try {
    const text = readFileSync('/root/.dsh/profiles/web/cordis.patch.yml', 'utf8')
    const block = text.split('- id: agent-preset-registry')[1] || ''
    const sel = /selectedDefault:\s*([A-Za-z0-9-]+)/.exec(block)
    if (sel) return sel[1]
    const def = /default:\s*([A-Za-z0-9-]+)/.exec(block)
    if (def) return def[1]
  } catch {}
  return '—'
}

function info(locale) {
  const s = statusSync()
  let startedAt = null
  try { startedAt = JSON.parse(readFileSync(join(RUN, 'started.json'), 'utf8')).at } catch {}
  const upMin = startedAt && s.host ? Math.max(0, Math.round((Date.now() - startedAt) / 60000)) : null
  let dshVersion = null
  try { dshVersion = JSON.parse(readFileSync('/opt/dsh/node_modules/@deepseek-ai/dsh/package.json', 'utf8')).version } catch {}
  return {
    ...s, upMin, dshVersion,
    presetRaw: currentPreset(),
    preset: presetLabel(currentPreset(), locale),
    hostRssMb: s.host ? rssMb(s.hostPid) : null,
    proxyRssMb: s.proxy ? rssMb(s.proxyPid) : null,
    logs: { dir: RUN, hostBytes: size(join(RUN, 'host.log')), proxyBytes: size(join(RUN, 'proxy.log')) },
    lastHostLog: tail(join(RUN, 'host.log')),
    lastProxyLog: tail(join(RUN, 'proxy.log')),
  }
}

const stateText = (i, locale) => (i.ready ? T(locale, 'runningState') : (i.enabled ? T(locale, 'startingState') : T(locale, 'stoppedState')))

function toggleLogic(locale) {
  const s = statusSync()
  if (s.enabled || s.running) {
    stop()
    return { toast: T(locale, 'toastClosed') }
  }
  open().catch(() => {})
  return { link: s.url, toast: T(locale, 'toastStarting') }
}

function panelView(caps) {
  const locale = caps && caps.locale
  const i = info(locale)
  const pidText = (pid, aliveNow) => (pid ? `${pid}${aliveNow ? '' : T(locale, 'exited')}` : '—')
  const mem = i.hostRssMb == null && i.proxyRssMb == null
    ? '—'
    : `${i.hostRssMb ?? '—'} MB${i.proxyRssMb != null ? ` + ${i.proxyRssMb} MB` : ''}`
  const view = {
    type: 'stack',
    v: 2,
    title: isEn(locale) ? 'On-device web' : '真机网页版',
    children: [
      {
        type: 'callout',
        tone: i.running ? 'good' : (i.enabled ? 'info' : 'warn'),
        text: i.running ? T(locale, 'calloutRunning', { url: i.url }) : (i.enabled ? T(locale, 'calloutStarting') : T(locale, 'calloutStopped')),
      },
      {
        type: 'keyValue',
        items: [
          [T(locale, 'kStatus'), stateText(i, locale)],
          [T(locale, 'kHttps'), i.url],
          [T(locale, 'kPlain'), i.plainUrl],
          [T(locale, 'kHostPort'), String(i.hostPort)],
          [T(locale, 'kProxyPort'), String(i.proxyPort)],
          [T(locale, 'kPlainPort'), String(i.plainPort)],
          [T(locale, 'kHostPid'), pidText(i.hostPid, i.host)],
          [T(locale, 'kProxyPid'), pidText(i.proxyPid, i.proxy)],
          [T(locale, 'kMemory'), mem],
          [T(locale, 'kUptime'), i.upMin == null ? '—' : T(locale, 'minutes', { n: i.upMin })],
          [T(locale, 'kDsh'), i.dshVersion || '—'],
          [T(locale, 'kPreset'), i.preset],
          [T(locale, 'kLogs'), i.logs.dir],
        ],
      },
      {
        type: 'list',
        items: [
          { title: 'host.log', subtitle: `${i.logs.hostBytes ?? 0} B · ${i.lastHostLog || T(locale, 'emptyLog')}` },
          { title: 'proxy.log', subtitle: `${i.logs.proxyBytes ?? 0} B · ${i.lastProxyLog || T(locale, 'emptyLog')}` },
        ],
      },
      { type: 'text', text: T(locale, 'lockNote'), tone: 'muted' },
      { type: 'text', text: T(locale, 'tlsNote'), tone: 'muted' },
      {
        type: 'actions',
        items: [
          { label: i.enabled || i.running ? T(locale, 'btnOpen') : T(locale, 'btnStart'), action: i.enabled || i.running ? 'open' : 'toggle', style: 'primary' },
          ...(i.running ? [{ label: T(locale, 'btnCopyPlain'), action: 'copy-plain' }] : []),
          ...(i.enabled || i.running ? [{ label: T(locale, 'btnStop'), action: 'stop' }] : []),
          { label: T(locale, 'btnRefresh'), action: 'refresh' },
        ],
      },
    ],
  }
  // 按键放最上面：页底太难按
  const ai = view.children.findIndex((c) => c.type === 'actions')
  if (ai > 1) { const [acts] = view.children.splice(ai, 1); view.children.splice(1, 0, acts) }
  return view
}

const panelData = (scope, emit, caps) => {
  const locale = caps && caps.locale
  emit(info(locale))
  const off = setStateListener(() => emit(info(locale)))
  return () => { try { off() } catch {} }
}

// 从面板里点的动作都带 refresh：宿主收到后立刻重新拉一次 view，
// 不会再出现“按了启动/停止，面板还停在旧状态”。（refresh 只能由本插件的面板触发，所以不放进 toggleLogic。）
const panelActions = {
  toggle: (scope, event) => ({ ...toggleLogic(event && event.locale), refresh: true }),
  open: (scope, event) => (statusSync().enabled ? { link: urlHttps(), refresh: true } : { ...toggleLogic(event && event.locale), refresh: true }),
  'copy-plain': (scope, event) => ({ copy: urlPlain(), toast: T(event && event.locale, 'toastCopied') }),
  stop: (scope, event) => { stop(); return { toast: T(event && event.locale, 'toastClosed'), refresh: true } },
  refresh: () => ({ refresh: true }),
}

export function apply(ctx) {
  let pushStrip = null
  autoStartIfEnabled()

  ctx.inject(['dshGo'], (ctx) => {
    panelsApi = ctx.dshGo
    for (const id of ['toggle-capsule', 'toggle-tool', 'toggle-menu', 'toggle-action']) {
      ctx.dshGo.on(id, (scope, event) => toggleLogic(event && event.locale))
    }
    ctx.dshGo.on('info-action', () => ({ open: 'panel:p-chat' }))

    ctx.dshGo.strip('info-strip', (scope, emit, caps) => {
      const locale = caps && caps.locale
      const push = () => {
        const s = statusSync()
        const key = s.ready ? 'stripRunning' : (s.enabled ? 'stripStarting' : 'stripStopped')
        const text = T(locale, key).slice(0, 24)
        try { writeFileSync(join(RUN, 'strip.log'), `${new Date().toISOString()} emit ${text} ready=${s.ready} enabled=${s.enabled}\n`, { flag: 'a' }) } catch {}
        emit({ text, icon: 'globe', tone: s.ready ? 'good' : (s.enabled ? 'info' : 'muted') })
      }
      pushStrip = push
      const offState = setStateListener(push)
      push()
      let watcher = null
      // ready 出现 / 开关位变化时，状态条和面板一起更新（文件事件，不是轮询）
      try { watcher = watch(RUN, (event, file) => { if (file === 'ready' || file === 'cookie.txt' || file === 'enabled') { push(); refreshPanels() } }) } catch {}
      return () => { if (pushStrip === push) pushStrip = null; try { offState() } catch {}; try { watcher?.close() } catch {} }
    })

    ctx.on('session/event', (session, event) => {
      const t = event?.type
      if (t === 'turn/end' || t === 'user/message' || t === 'assistant/message') pushStrip?.()
    })

    for (const id of ['p-features', 'p-chat']) {
      // 记住面板用过的 scope，notify() 里才能把 refresh 指回同一个会话
      ctx.dshGo.panel(id, {
        view: (scope, caps) => { panelScopes.set(id, scope); return panelView(caps) },
        data: (scope, emit, caps) => { panelScopes.set(id, scope); return panelData(scope, emit, caps) },
        actions: panelActions,
      })
    }
  })
}
