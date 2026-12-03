// 免鉴权入口，端口由 index.js 用环境变量传入（默认 3081 主机 → 3082 https / 3083 明文）。
// 主机可能还在启动：这时先回“正在启动”过渡页（每秒自动刷新），
// 等主机就绪、拿到鉴权 cookie 后自动进入真实界面。
const https = require('node:https');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const UPSTREAM_HOST = '127.0.0.1';
const UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT || 3099);
const PROXY_PORT = Number(process.env.PROXY_PORT || 3092);
const HTTP_PORT = Number(process.env.PROXY_HTTP_PORT || 3093);
const HOST_LOG = process.env.HOST_LOG || '';
const COOKIE_FILE = process.env.COOKIE_FILE || '';
const READY_FILE = process.env.READY_FILE || '';
const CERT = process.env.TLS_CERT;
const KEY = process.env.TLS_KEY;
const ORIGIN = `http://${UPSTREAM_HOST}:${UPSTREAM_PORT}`;

let cookie = process.env.UPSTREAM_COOKIE || '';
let busy = false;
const quiet = () => {};

const markReady = () => { try { if (READY_FILE) fs.writeFileSync(READY_FILE, String(Date.now())); } catch {} };
const markNotReady = () => { try { if (READY_FILE) fs.unlinkSync(READY_FILE); } catch {} };
// 只清内存没用：下一个请求 readSaved() 会把磁盘上的旧 cookie 读回来，必须连文件一起删
const forgetCookie = () => { cookie = ''; try { if (COOKIE_FILE) fs.unlinkSync(COOKIE_FILE); } catch {} };

// 从磁盘复用 cookie 也算就绪：以前这里只赋值不写 ready，
// 代理重启一次 ready 就永远缺失，界面卡在“启动中”。
function readSaved() {
  if (cookie || !COOKIE_FILE) return;
  try {
    const v = fs.readFileSync(COOKIE_FILE, 'utf8').trim();
    if (v) { cookie = v; markReady(); }
  } catch {}
}

function exchange() {
  if (busy || cookie || !HOST_LOG) return;
  let text = '';
  try { text = fs.readFileSync(HOST_LOG, 'utf8'); } catch { return; }
  const m = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/.exec(text);
  if (!m) return;
  busy = true;
  http.get(m[0], (res) => {
    const raw = res.headers['set-cookie'];
    res.resume();
    if (raw && raw[0]) {
      cookie = raw[0].split(';')[0];
      try { if (COOKIE_FILE) fs.writeFileSync(COOKIE_FILE, cookie); } catch {}
      markReady();
    }
    busy = false;
  }).on('error', () => { busy = false; });
}

const WAITING = (code) => `<!doctype html><meta charset="utf-8"><title>正在启动</title>
<meta http-equiv="refresh" content="1">
<body style="font-family:system-ui;background:#0f1226;color:#dfe3ff;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center;line-height:1.7">
  <div style="font-size:42px">🐋</div>
  <h2 style="font-weight:600">正在启动网页后端…</h2>
  <p style="color:#9aa3d0">状态码 ${code || '启动中'}｜本页每秒自动刷新，就绪后自动进入</p>
</div></body>`;

const handle = (req, res) => {
  readSaved();
  if (!cookie) exchange();
  if (!cookie) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(WAITING('等待主机'));
    return;
  }
  const headers = { ...req.headers, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}`, cookie };
  if (headers.origin !== undefined) headers.origin = ORIGIN;
  if (headers.referer !== undefined) headers.referer = `${ORIGIN}/`;
  delete headers['accept-encoding'];
  const up = http.request({ host: UPSTREAM_HOST, port: UPSTREAM_PORT, method: req.method, path: req.url, headers }, (ur) => {
    // 旧 cookie 失效（主机换了 token）：清掉、撤销就绪，回过渡页，下一次请求重新换 cookie
    if (ur.statusCode === 401 || ur.statusCode === 403) {
      ur.resume();
      forgetCookie();
      markNotReady();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(WAITING('正在重新鉴权'));
      setTimeout(exchange, 0);
      return;
    }
    markReady();
    res.writeHead(ur.statusCode || 502, ur.headers);
    ur.pipe(res);
  });
  up.on('error', () => {
    forgetCookie(); // 主机没了：清掉旧 cookie（含磁盘），下一轮重新换取
    markNotReady(); // 别让界面继续显示“运行中”
    if (!res.headersSent) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(WAITING('主机重启中')); }
    else res.end();
  });
  req.on('error', quiet); res.on('error', quiet);
  res.on('close', () => up.destroy());
  req.pipe(up);
};

const onUpgrade = (req, socket) => {
  socket.on('error', quiet);
  if (!cookie) { socket.destroy(); return; }
  const headers = { ...req.headers, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}`, cookie };
  if (headers.origin !== undefined) headers.origin = ORIGIN;
  const up = http.request({ host: UPSTREAM_HOST, port: UPSTREAM_PORT, method: req.method, path: req.url, headers });
  up.on('upgrade', (ur, usocket, uhead) => {
    markReady();
    socket.write('HTTP/1.1 101 Switching Protocols\r\n' + Object.entries(ur.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
    if (uhead?.length) usocket.write(uhead);
    usocket.on('error', quiet);
    socket.pipe(usocket); usocket.pipe(socket);
    socket.on('close', () => usocket.destroy());
  });
  up.on('error', () => socket.destroy());
  up.end();
};

const wire = (srv, label) => {
  srv.on('upgrade', onUpgrade);
  srv.on('clientError', (err, socket) => socket.destroy());
  srv.on('error', (e) => { console.error(`listen failed (${label}):`, e.code || e.message); process.exit(1); });
};
// 主机日志一出现 token 就去换 cookie（文件事件，不用定时器）
try {
  if (HOST_LOG) fs.watch(path.dirname(HOST_LOG), (event, file) => {
    if (!file || String(file).startsWith('host.log')) exchange();
  });
} catch {}
try { exchange(); } catch {}

// 证书由 index.js 现场签发；没有就直接不开 https，明文入口照常工作
let secure = null;
if (CERT && KEY) {
  try {
    secure = https.createServer({ cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY) }, handle);
  } catch (e) {
    secure = null;
    console.error('https disabled: ' + (e.message || e));
  }
} else {
  console.error('https disabled: no cert/key supplied');
}
const plain = http.createServer(handle);
if (secure) {
  wire(secure, 'https');
  secure.listen(PROXY_PORT, '127.0.0.1', () => console.log(`https entry: https://127.0.0.1:${PROXY_PORT}/`));
}
wire(plain, 'http');
plain.listen(HTTP_PORT, '127.0.0.1', () => console.log(`http entry: http://127.0.0.1:${HTTP_PORT}/`));
