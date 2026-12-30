'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AGENTS } = require('./agents');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.ANTHROPIC_API_KEY || '';
const DAILY_TOKEN_BUDGET = Number(process.env.DAILY_TOKEN_BUDGET) || 500000;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || 3;
const MAX_FILES_PER_RUN = 40;
const MAX_FILE_BYTES = 200 * 1024;
const PROJECTS_DIR = path.join(__dirname, 'projects');
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
};

// ---------- الحالة ----------
const runs = new Map();
const budget = { day: todayKey(), tokens: 0 };
let running = 0;
const waiting = [];

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function budgetLeft() {
  if (budget.day !== todayKey()) {
    budget.day = todayKey();
    budget.tokens = 0;
  }
  return DAILY_TOKEN_BUDGET - budget.tokens;
}

// حد أقصى للتشغيل المتزامن: الباقي ينتظر في الطابور
function acquireSlot() {
  if (running < MAX_CONCURRENT) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function releaseSlot() {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

function addLog(run, msg) {
  run.log.push(`${new Date().toLocaleTimeString('ar-EG')}  ${msg}`);
}

// ---------- استدعاء النموذج ----------
async function callModel(agent, task) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: agent.model,
      max_tokens: agent.maxTokens,
      system: agent.system,
      messages: [{ role: 'user', content: task }],
    }),
    signal: AbortSignal.timeout(180000),
  });

  if (!res.ok) {
    throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }

  const data = await res.json();
  const text = (data.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  const used = (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0);
  return { text, used };
}

// ---------- تحليل الرد ----------
function parseAgentOutput(text) {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start === -1 || end === -1) {
    throw new Error(`الرد لا يحتوي JSON. بداية الرد: ${t.slice(0, 120)}`);
  }
  let obj;
  try {
    obj = JSON.parse(t.slice(start, end + 1));
  } catch (e) {
    throw new Error(`تعذّر تحليل JSON: ${e.message}`);
  }
  if (typeof obj.summary !== 'string' || !Array.isArray(obj.files)) {
    throw new Error('شكل JSON غير متوقع (ينقص summary أو files)');
  }
  return obj;
}

// ---------- كتابة الملفات بأمان ----------
function writeAgentFiles(run, agent, files) {
  const base = path.join(PROJECTS_DIR, run.project, agent.folder);
  fs.mkdirSync(base, { recursive: true });
  const written = [];

  for (const f of files.slice(0, MAX_FILES_PER_RUN)) {
    if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') continue;
    if (path.isAbsolute(f.path)) {
      addLog(run, `رفض مساراً مطلقاً: ${f.path}`);
      continue;
    }
    const target = path.resolve(base, f.path);
    if (!target.startsWith(base + path.sep)) {
      addLog(run, `رفض مساراً خارج مجلد الوكيل: ${f.path}`);
      continue;
    }
    if (Buffer.byteLength(f.content, 'utf8') > MAX_FILE_BYTES) {
      addLog(run, `تم تجاوز الحد لحجم الملف: ${f.path}`);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content, 'utf8');
    written.push(path.relative(PROJECTS_DIR, target));
  }
  return written;
}

// ---------- تشغيل وكيل واحد ----------
async function runAgent(run, agent) {
  await acquireSlot();
  try {
    if (!API_KEY) throw new Error('ANTHROPIC_API_KEY غير مضبوط');
    if (budgetLeft() <= 0) throw new Error('تجاوزت الميزانية اليومية للتوكنز');

    run.status = 'working';
    addLog(run, `بدأ ${agent.nameAr} العمل`);

    const { text, used } = await callModel(agent, run.task);
    budget.tokens += used;
    addLog(run, `اكتمل الرد (${used} توكن)`);

    const parsed = parseAgentOutput(text);
    run.files = writeAgentFiles(run, agent, parsed.files);
    run.summary = parsed.summary;
    run.status = 'done';
    addLog(run, `كتب ${run.files.length} ملف`);
  } catch (err) {
    run.status = 'failed';
    run.error = err.message;
    addLog(run, `فشل: ${err.message}`);
  } finally {
    releaseSlot();
  }
}

// ---------- HTTP ----------
function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e6) {
        reject(new Error('الطلب كبير جداً'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('JSON غير صالح في الطلب'));
      }
    });
  });
}

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/api/agents') {
      return sendJson(res, 200, AGENTS.map(({ system, ...meta }) => meta));
    }

    if (req.method === 'GET' && url.pathname === '/api/runs') {
      const list = [...runs.values()].slice(-100).reverse();
      return sendJson(res, 200, list);
    }

    if (req.method === 'GET' && url.pathname === '/api/usage') {
      return sendJson(res, 200, {
        day: budget.day,
        tokensUsed: budget.tokens,
        dailyLimit: DAILY_TOKEN_BUDGET,
        running,
        queued: waiting.length,
        maxConcurrent: MAX_CONCURRENT,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/run') {
      const body = await readBody(req);
      const task = String(body.task || '').trim();
      if (!task) return sendJson(res, 400, { error: 'اكتب المهمة أولاً' });
      if (task.length > 4000) return sendJson(res, 400, { error: 'المهمة طويلة جداً (الحد 4000 حرف)' });

      const requested = Array.isArray(body.agents) ? body.agents : [];
      const selected = AGENTS.filter((a) => requested.includes(a.id));
      if (!selected.length) return sendJson(res, 400, { error: 'اختر وكيلاً واحداً على الأقل' });

      const project = /^[a-z0-9-]{1,40}$/.test(body.project || '') ? body.project : 'default';

      const created = selected.map((agent) => {
        const run = {
          id: crypto.randomUUID(),
          agent: agent.id,
          agentName: agent.nameAr,
          project,
          task,
          status: 'queued',
          summary: '',
          files: [],
          error: '',
          log: [],
          createdAt: new Date().toISOString(),
        };
        runs.set(run.id, run);
        return { run, agent };
      });

      // كل الوكلاء يبدؤون في نفس اللحظة، والمحدد MAX_CONCURRENT يتحكم بعدد من يعمل فعلياً
      for (const { run, agent } of created) {
        runAgent(run, agent);
      }

      return sendJson(res, 202, { runs: created.map(({ run }) => run.id) });
    }

    if (req.method === 'GET') return serveStatic(url.pathname, res);

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    sendJson(res, 400, { error: err.message });
  }
});

fs.mkdirSync(PROJECTS_DIR, { recursive: true });
server.listen(PORT, () => {
  console.log(`أولاد الطاهر تعمل على http://localhost:${PORT}`);
  if (!API_KEY) console.log('تنبيه: ANTHROPIC_API_KEY غير مضبوط، التشغيل سيفشل حتى تضبطه.');
});
