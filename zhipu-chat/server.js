// 智谱 GLM 聊天客户端 - Node.js 20 后端（零依赖）
// 与 Python 版 app.py 功能一致：聊天 SSE 代理 + 本地用量统计 + ASR/TTS 代理 + 配额查询
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const CHAT_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
const ASR_URL = 'https://open.bigmodel.cn/api/paas/v4/audio/transcriptions';
const TTS_URL = 'https://open.bigmodel.cn/api/paas/v4/audio/speech';
const QUOTA_URL = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit';

// 官方定价 元/百万tokens (输入, 输出), 来源 docs.bigmodel.cn/cn/guide/start/pricing
const PRICES = {
  'glm-5.4': [8, 28], 'glm-5.3': [8, 28], 'glm-5.3-flash': [0.8, 2.8],
  'glm-5.3-flashx': [2, 7], 'glm-5.3-flashx-legal': [2, 7], 'glm-5.2': [8, 28],
  'glm-5.1': [8, 28], 'glm-5-turbo': [7, 26], 'glm-5': [6, 22],
  'glm-4.7': [4, 16], 'glm-4.7-flashx': [0.5, 3], 'glm-4.5-air': [0.8, 6],
  'glm-4.6v': [2, 6], 'glm-4.6v-flashx': [0.3, 3], 'glm-4.5v': [4, 12],
  'glm-5v-turbo': [7, 26], 'glm-4.1v-thinking-flashx': [2, 2],
  'glm-4-plus': [5, 5], 'glm-4-air-250414': [0.5, 0.5], 'glm-4-long': [1, 1],
  'glm-ocr': [0.2, 0.2],
  'glm-4.7-flash': [0, 0], 'glm-4.5-flash': [0, 0], 'glm-4-flash-250414': [0, 0],
  'glm-z1-flash': [0, 0], 'glm-4.6v-flash': [0, 0],
  'glm-4.1v-thinking-flash': [0, 0], 'glm-4v-flash': [0, 0],
};

// 运行时可写目录仅限 TMPDIR（/tmp 兜底），应用文件视为不可变
const DATA_DIR = path.join(process.env.TMPDIR || '/tmp', 'zhipu-chat');
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');

const INDEX_HTML = path.join(__dirname, 'public', 'index.html');

// ---------- 本地用量统计 ----------
function loadUsage() {
  try { return JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')); } catch (e) { return {}; }
}
function saveUsage(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(USAGE_FILE, JSON.stringify(data));
}
function recordUsage(model, pt, ct) {
  if (!model || (pt === 0 && ct === 0)) return;
  const [pin, pout] = PRICES[model] || [0, 0];
  const cost = (pt * pin + ct * pout) / 1e6;
  const data = loadUsage();
  const today = new Date().toISOString().slice(0, 10);
  const day = (data[today] = data[today] || {});
  const m = (day[model] = day[model] || { calls: 0, pt: 0, ct: 0, cost: 0 });
  m.calls += 1; m.pt += pt; m.ct += ct; m.cost = Math.round((m.cost + cost) * 1e6) / 1e6;
  saveUsage(data);
}
function usageStats() {
  const data = loadUsage();
  const today = new Date().toISOString().slice(0, 10);
  const weekStart = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
  const out = { today: {}, week: {} };
  for (const [day, models] of Object.entries(data)) {
    const bucket = day === today ? out.today : (day >= weekStart ? out.week : null);
    if (!bucket) continue;
    for (const [model, m] of Object.entries(models)) {
      const b = (bucket[model] = bucket[model] || { calls: 0, pt: 0, ct: 0, cost: 0 });
      b.calls += m.calls; b.pt += m.pt; b.ct += m.ct;
      b.cost = Math.round((b.cost + m.cost) * 1e6) / 1e6;
    }
  }
  for (const bucket of Object.values(out)) {
    const items = Object.entries(bucket);
    bucket.total_cost = Math.round(items.reduce((s, [, v]) => s + v.cost, 0) * 1e6) / 1e6;
    bucket.total_calls = items.reduce((s, [, v]) => s + v.calls, 0);
  }
  return out;
}

// ---------- 工具 ----------
function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function sendErr(res, code, message) {
  sendJSON(res, code, { detail: { error: { code: 'error', message } } });
}
async function parseJsonBody(req) {
  const raw = await readBody(req, 10 * 1024 * 1024);
  try { return JSON.parse(raw.toString('utf8')); } catch (e) { return null; }
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      const html = fs.readFileSync(INDEX_HTML);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (req.method === 'POST' && u.pathname === '/api/chat') return await handleChat(req, res);
    if (req.method === 'POST' && u.pathname === '/api/asr') return await handleAsr(req, res);
    if (req.method === 'POST' && u.pathname === '/api/tts') return await handleTts(req, res);
    if (req.method === 'POST' && u.pathname === '/api/balance') return await handleBalance(req, res);

    sendErr(res, 404, '接口不存在');
  } catch (e) {
    if (!res.headersSent) sendErr(res, 500, '服务器内部错误: ' + e.message);
    else res.end();
  }
});

// ---------- 聊天（SSE 透传 + usage 统计） ----------
async function handleChat(req, res) {
  const body = await parseJsonBody(req);
  if (!body) return sendErr(res, 400, '请求体不是合法 JSON');
  const apiKey = (body.api_key || '').trim();
  const model = (body.model || '').trim();
  const messages = body.messages || [];
  if (!apiKey) return sendErr(res, 400, '请先在右上角填写智谱 API Key');
  if (!model || !messages.length) return sendErr(res, 400, '缺少 model 或 messages');

  const payload = { model, messages, stream: true, stream_options: { chunk_include_usage: true } };
  if (body.temperature != null) payload.temperature = body.temperature;
  if (body.max_tokens) payload.max_tokens = body.max_tokens;

  let up;
  try {
    up = await fetch(CHAT_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(300000),
    });
  } catch (e) {
    return sendSseError(res, '网络错误: ' + e.message);
  }

  if (!up.ok) {
    const txt = await up.text().catch(() => '');
    let msg = txt.slice(0, 300);
    try { msg = JSON.parse(txt).error.message || msg; } catch (e) {}
    return sendSseError(res, msg || `上游错误(${up.status})`);
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
    'Connection': 'keep-alive',
  });

  const dec = new TextDecoder();
  let buf = '', usage = null, clientGone = false;
  res.on('close', () => { clientGone = true; });

  try {
    for await (const chunk of up.body) {
      if (clientGone) break;
      const text = buf + dec.decode(chunk, { stream: true });
      const lines = text.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (!t || t.startsWith(':')) continue;
        if (t.startsWith('data:')) {
          const data = t.slice(5).trim();
          if (data !== '[DONE]') {
            try {
              const obj = JSON.parse(data);
              if (obj.usage) usage = obj.usage;
            } catch (e) {}
          }
        }
        res.write(line + '\n\n');
      }
    }
    if (buf.trim()) res.write(buf.trim() + '\n\n');
  } catch (e) {
    if (!clientGone) {
      res.write(`data: ${JSON.stringify({ upstream_error: true, message: '网络错误: ' + e.message })}\n\n`);
      res.write('data: [DONE]\n\n');
    }
  } finally {
    try { res.end(); } catch (e) {}
    if (usage) {
      try {
        recordUsage(model, usage.prompt_tokens || 0, usage.completion_tokens || 0);
      } catch (e) {}
    }
  }
}

function sendSseError(res, message) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ upstream_error: true, message })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

// ---------- 语音识别 ASR ----------
async function handleAsr(req, res) {
  const ct = req.headers['content-type'] || '';
  if (!ct.includes('multipart/form-data')) return sendErr(res, 400, '需要 multipart/form-data 上传');
  const parsed = new Request('http://internal/asr', {
    method: 'POST',
    headers: { 'content-type': ct },
    body: req,
    duplex: 'half',
  });
  let form;
  try { form = await parsed.formData(); } catch (e) { return sendErr(res, 400, '表单解析失败: ' + e.message); }
  const apiKey = String(form.get('api_key') || '').trim();
  const file = form.get('file');
  if (!apiKey) return sendErr(res, 400, '请先填写 API Key');
  if (!file || typeof file === 'string') return sendErr(res, 400, '缺少音频文件');

  const blob = new Blob([await file.arrayBuffer()], { type: file.type || 'audio/wav' });
  const upForm = new FormData();
  upForm.append('model', 'glm-asr-2512');
  upForm.append('stream', 'false');
  upForm.append('file', blob, file.name || 'audio.wav');

  let up;
  try {
    up = await fetch(ASR_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: upForm,
      signal: AbortSignal.timeout(120000),
    });
  } catch (e) { return sendErr(res, 502, '语音识别请求失败: ' + e.message); }

  const j = await up.json().catch(() => null);
  if (!j) return sendErr(res, 502, '语音识别返回异常');
  if (!up.ok || j.error) {
    return sendErr(res, up.ok ? 502 : up.status, '语音识别失败: ' + (j.error?.message || JSON.stringify(j).slice(0, 300)));
  }
  sendJSON(res, 200, { text: j.text || '' });
}

// ---------- 语音合成 TTS ----------
async function handleTts(req, res) {
  const body = await parseJsonBody(req);
  if (!body) return sendErr(res, 400, '请求体不是合法 JSON');
  const apiKey = (body.api_key || '').trim();
  const text = (body.text || '').trim();
  if (!apiKey) return sendErr(res, 400, '请先填写 API Key');
  if (!text) return sendErr(res, 400, '没有可朗读的文本');

  let speed = Number(body.speed) || 1.0;
  speed = Math.max(0.5, Math.min(2.0, speed));
  const payload = {
    model: 'glm-tts',
    input: text.slice(0, 1024),
    voice: body.voice || 'tongtong',
    response_format: 'wav',
    speed,
  };

  let up;
  try {
    up = await fetch(TTS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120000),
    });
  } catch (e) { return sendErr(res, 502, '语音合成请求失败: ' + e.message); }

  const ct = up.headers.get('content-type') || '';
  if (!up.ok || ct.startsWith('application/json')) {
    const j = await up.json().catch(() => null);
    let msg = j?.error?.message || (j ? JSON.stringify(j).slice(0, 300) : `返回异常(${up.status})`);
    return sendErr(res, 502, '语音合成失败: ' + msg);
  }

  res.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' });
  try {
    for await (const chunk of up.body) res.write(Buffer.from(chunk));
    res.end();
  } catch (e) {
    try { res.end(); } catch (e2) {}
  }
}

// ---------- 余额 / 配额 ----------
async function handleBalance(req, res) {
  const body = await parseJsonBody(req);
  if (!body) return sendErr(res, 400, '请求体不是合法 JSON');
  const apiKey = (body.api_key || '').trim();
  if (!apiKey) return sendErr(res, 400, '请先填写 API Key');

  let quota = null, quotaError = null;
  for (const auth of [`Bearer ${apiKey}`, apiKey]) {
    let up, j = null;
    try {
      up = await fetch(QUOTA_URL, { headers: { Authorization: auth }, signal: AbortSignal.timeout(30000) });
      j = await up.json().catch(() => null);
    } catch (e) {
      quotaError = '网络错误: ' + e.message;
      break;
    }
    if (j && j.success) { quota = j; break; }
    if (j && j.code === 401) { quotaError = j.msg || 'API Key 无效'; continue; }
    quotaError = (j && j.msg) || `查询失败(${up ? up.status : '??'})`;
    break;
  }

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  sendJSON(res, 200, { quota, quota_error: quotaError, local: usageStats(), time });
}

// ---------- 启动 ----------
const PORT = Number(process.env.PORT || 8848);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`GLM chat server listening on 0.0.0.0:${PORT}`);
});
process.on('uncaughtException', (e) => {
  console.error('uncaught:', e && e.message);
});
