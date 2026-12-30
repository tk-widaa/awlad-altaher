'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { loadEnvFile } = require('./src/utils/env');
loadEnvFile();

const { AGENT_LIST } = require('./src/agents');
const { Store } = require('./src/services/store');
const { AIProviderService } = require('./src/services/ai-provider');
const { MemoryService } = require('./src/services/memory');
const { AuthorizationService } = require('./src/services/authorization');
const { WorkspaceService } = require('./src/services/workspace');
const { OrchestratorService } = require('./src/services/orchestrator');
const { ProactiveService } = require('./src/services/proactive');
const { IntegrationsService } = require('./src/services/integrations');
const { SupabaseDB } = require('./src/services/supabase-db');
const { AuthSessionService } = require('./src/services/auth-session');
const { scanFiles } = require('./src/services/security-scanner');
const { safeResolve } = require('./src/utils/fs-safe');
const { IS_SERVERLESS } = require('./src/utils/paths');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

// ---------- Initialize Services ----------
const authSession = new AuthSessionService();
const supabaseDb = new SupabaseDB();
const store = new Store();
store.setDb(supabaseDb);
const ai = new AIProviderService(store);
const memory = new MemoryService(store);
memory.setDb(supabaseDb);
const auth = new AuthorizationService(store);
auth.setDb(supabaseDb);
const workspace = new WorkspaceService(store, auth);
workspace.setDb(supabaseDb);
const orchestrator = new OrchestratorService({ store, ai, memory, auth, workspace });
const proactive = new ProactiveService({ store, ai, memory, workspace, auth });
const integrations = new IntegrationsService(auth);

let hydratePromise = null;
async function ensureHydrated() {
  if (!supabaseDb.isEnabled()) return;
  if (supabaseDb.hydratedAt) return;
  if (!hydratePromise) {
    hydratePromise = (async () => {
      try {
        const [blobs, projectFiles] = await Promise.all([
          supabaseDb.getAllBlobs(),
          supabaseDb.getAllProjectFiles(),
        ]);
        store.applyRemote(blobs.state, blobs.settings);
        memory.applyRemote(blobs.memories);
        auth.applyRemote(blobs.authorization, blobs.audit);
        workspace.applyRemote(blobs['workspace-meta'], projectFiles);
        supabaseDb.hydratedAt = new Date().toISOString();
      } catch (err) {
        console.error('[supabase-hydrate]', err.message);
      } finally {
        hydratePromise = null;
      }
    })();
  }
  await hydratePromise;
}

// ---------- SSE Clients ----------
const sseClients = new Set();
store.on('event', (event) => {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
});

// ---------- HTTP Helpers ----------
function setSecurityHeaders(res, { allowIframe = false } = {}) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  if (!allowIframe) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com; font-src 'self' https://fonts.gstatic.com https://cdnjs.cloudflare.com data:; img-src 'self' data: blob: https:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self';"
    );
  } else {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  setSecurityHeaders(res);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body, 'utf8') > maxBytes) {
        reject(new Error('Request payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', reject);
  });
}

function serveFile(res, absPath, { allowIframe = false } = {}) {
  fs.readFile(absPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    setSecurityHeaders(res, { allowIframe });
    if (allowIframe) {
      // Sandboxed preview isolation header
      res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https://fonts.googleapis.com https://fonts.gstatic.com;");
    }
    const ext = path.extname(absPath).toLowerCase();
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

// ---------- Request Router ----------
async function handleApi(req, res, url) {
  const { pathname, searchParams } = url;
  const method = req.method;

  // Same-origin CSRF protection for all mutating API calls
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !authSession.isSameOrigin(req)) {
    return sendJson(res, 403, { error: 'Cross-origin request rejected.' });
  }

  // Public auth endpoints
  if (method === 'GET' && pathname === '/api/auth/status') {
    return sendJson(res, 200, {
      enabled: authSession.isEnabled(),
      authenticated: authSession.isAuthenticated(req),
    });
  }
  if (method === 'POST' && pathname === '/api/auth/login') {
    if (!authSession.isEnabled()) {
      return sendJson(res, 200, { ok: true, enabled: false, authenticated: true });
    }
    const ip = authSession.getClientIp(req);
    const rate = authSession.checkRateLimit(ip);
    if (!rate.allowed) {
      return sendJson(res, 429, {
        error: `Too many login attempts. Retry in ${rate.retryAfterSec}s.`,
      });
    }
    const body = await readJsonBody(req, 16 * 1024);
    if (!authSession.verifyPassword(body.password)) {
      authSession.recordFailure(ip);
      auth.logAudit({ actor: 'anonymous', action: 'auth.login.failed', target: ip });
      return sendJson(res, 401, { error: 'Invalid password.' });
    }
    authSession.clearFailures(ip);
    const token = authSession.createToken();
    auth.logAudit({ actor: 'ambassador', action: 'auth.login.success', target: ip });
    return sendJson(
      res,
      200,
      { ok: true, enabled: true, authenticated: true },
      { 'set-cookie': authSession.buildSessionCookie(req, token) }
    );
  }
  if (method === 'POST' && pathname === '/api/auth/logout') {
    auth.logAudit({ actor: 'ambassador', action: 'auth.logout', target: authSession.getClientIp(req) });
    return sendJson(
      res,
      200,
      { ok: true },
      { 'set-cookie': authSession.buildClearCookie(req) }
    );
  }

  // Authentication gate for ALL remaining API endpoints
  if (!authSession.isAuthenticated(req)) {
    return sendJson(res, 401, { error: 'Authentication required.' });
  }

  // Bootstrap snapshot
  if (method === 'GET' && pathname === '/api/bootstrap') {
    return sendJson(res, 200, {
      agents: AGENT_LIST.map(({ baseSystemPrompt, ...meta }) => ({
        ...meta,
        status: store.state.agentStatus[meta.id],
        configured: ai.hasConfiguredProvider(meta.id),
        runtime: ai.resolveAgentConfig(meta.id).provider,
        model: ai.resolveAgentConfig(meta.id).model,
      })),
      projects: workspace.listProjects(),
      runs: store.state.runs.slice(0, 60),
      tasks: store.state.tasks.slice(0, 60),
      messages: store.state.messages.slice(-200),
      inbox: store.state.inbox.slice(0, 100),
      approvals: auth.listApprovals().slice(0, 100),
      grants: auth.listGrants().slice(0, 100),
      findings: store.state.findings.slice(-200),
      usage: store.getUsageSnapshot(),
      settings: store.getPublicSettings(),
      integrations: integrations.getStatus(),
      auditChain: auth.verifyAuditChain(),
      serverless: IS_SERVERLESS,
      database: supabaseDb.getStatus(),
    });
  }

  // Real-time SSE Stream
  if (method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 25000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

  // Settings
  if (method === 'GET' && pathname === '/api/settings') {
    return sendJson(res, 200, store.getPublicSettings());
  }
  if (method === 'PUT' && pathname === '/api/settings') {
    const body = await readJsonBody(req);
    const updated = store.updateSettings(body);
    proactive.start();
    auth.logAudit({ actor: 'ambassador', action: 'settings.updated', target: 'platform' });
    return sendJson(res, 200, updated);
  }

  // Projects
  if (method === 'GET' && pathname === '/api/projects') {
    return sendJson(res, 200, workspace.listProjects());
  }
  if (method === 'POST' && pathname === '/api/projects') {
    const body = await readJsonBody(req);
    const project = workspace.createProject(body);
    return sendJson(res, 201, project);
  }

  // Project Files
  const filesMatch = pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/files$/);
  if (filesMatch && method === 'GET') {
    return sendJson(res, 200, workspace.listFiles(filesMatch[1]));
  }

  const fileMatch = pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/file$/);
  if (fileMatch) {
    const projectId = fileMatch[1];
    if (method === 'GET') {
      const rel = searchParams.get('path') || '';
      return sendJson(res, 200, workspace.readFile(projectId, rel));
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      const result = workspace.writeFile(projectId, body.path, body.content, { actor: 'ambassador', force: true });
      return sendJson(res, 200, result);
    }
    if (method === 'DELETE') {
      const rel = searchParams.get('path') || '';
      return sendJson(res, 200, workspace.deleteFile(projectId, rel, { actor: 'ambassador' }));
    }
  }

  const folderMatch = pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/folder$/);
  if (folderMatch && method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 201, workspace.createFolder(folderMatch[1], body.path));
  }

  const unlockMatch = pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/unlock$/);
  if (unlockMatch && method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, workspace.unlockFile(unlockMatch[1], body.path));
  }

  const historyMatch = pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/history$/);
  if (historyMatch && method === 'GET') {
    const rel = searchParams.get('path') || '';
    return sendJson(res, 200, workspace.getHistory(historyMatch[1], rel));
  }

  const searchMatch = pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/search$/);
  if (searchMatch && method === 'GET') {
    const q = searchParams.get('q') || '';
    return sendJson(res, 200, workspace.search(searchMatch[1], q));
  }

  const scanMatch = pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/scan$/);
  if (scanMatch && method === 'POST') {
    const projectId = scanMatch[1];
    const files = workspace.readAllTextFiles(projectId);
    const findings = scanFiles(projectId, files);
    store.setFindingsForProject(projectId, findings);
    auth.logAudit({ actor: 'ambassador', action: 'security.scan', target: projectId, details: { findings: findings.length } });
    return sendJson(res, 200, { projectId, findings });
  }

  const exportMatch = pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/export\.zip$/);
  if (exportMatch && method === 'GET') {
    const projectId = exportMatch[1];
    const { filename, fileCount, buffer } = workspace.exportZipBuffer(projectId);
    auth.logAudit({ actor: 'ambassador', action: 'project.exported', target: projectId, details: { filename, fileCount } });
    setSecurityHeaders(res);
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${filename}"`,
      'content-length': buffer.length,
    });
    return res.end(buffer);
  }

  const ghPushMatch = pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/github\/push$/);
  if (ghPushMatch && method === 'POST') {
    const projectId = ghPushMatch[1];
    const body = await readJsonBody(req);
    const files = workspace.readAllTextFiles(projectId, 40, 500000);
    const result = await integrations.pushProjectToGithub({
      agentId: 'ambassador',
      projectId,
      repo: body.repo,
      branch: body.branch || 'main',
      commitMessage: body.commitMessage,
      files,
      ambassadorApproved: Boolean(body.ambassadorApproved),
    });
    return sendJson(res, 200, result);
  }

  const vercelDeployMatch = pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/vercel\/deploy$/);
  if (vercelDeployMatch && method === 'POST') {
    const projectId = vercelDeployMatch[1];
    const body = await readJsonBody(req);
    const files = workspace.readAllTextFiles(projectId, 60, 1500000);
    const result = await integrations.deployProjectToVercel({
      agentId: 'ambassador',
      projectId,
      projectName: body.projectName || projectId,
      target: body.target === 'production' ? 'production' : 'preview',
      files,
      ambassadorApproved: Boolean(body.ambassadorApproved),
    });
    return sendJson(res, 200, result);
  }

  // Orchestration: Website Build, 1:1 Chat, Group Chat, Abort
  if (method === 'POST' && pathname === '/api/build') {
    const body = await readJsonBody(req);
    const run = orchestrator.startWebsiteBuild({
      projectId: body.projectId || 'awlad-demo',
      prompt: body.prompt,
      allowAutoFix: body.allowAutoFix !== false,
      forceOverwrite: Boolean(body.forceOverwrite),
    });
    return sendJson(res, 202, run);
  }

  if (method === 'POST' && pathname === '/api/chat') {
    const body = await readJsonBody(req);
    const result = await orchestrator.chat(body);
    return sendJson(res, 200, result);
  }

  if (method === 'POST' && pathname === '/api/group-chat') {
    const body = await readJsonBody(req);
    const result = await orchestrator.groupChat(body);
    return sendJson(res, 200, result);
  }

  const abortMatch = pathname.match(/^\/api\/runs\/([a-z0-9-]+)\/abort$/i);
  if (abortMatch && method === 'POST') {
    const ok = orchestrator.abortRun(abortMatch[1]);
    return sendJson(res, ok ? 200 : 404, { aborted: ok });
  }

  // Memories
  const memMatch = pathname.match(/^\/api\/memories\/(widaa|georgina)$/);
  if (memMatch) {
    const agentId = memMatch[1];
    if (method === 'GET') {
      return sendJson(res, 200, memory.list(agentId, {
        projectId: searchParams.get('projectId') || null,
        query: searchParams.get('q') || '',
      }));
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const created = memory.add(agentId, body);
      return sendJson(res, 201, created || { duplicate: true });
    }
  }
  const memDelMatch = pathname.match(/^\/api\/memories\/(widaa|georgina)\/([a-z0-9-]+)$/i);
  if (memDelMatch && method === 'DELETE') {
    return sendJson(res, 200, { deleted: memory.delete(memDelMatch[1], memDelMatch[2]) });
  }

  // Inbox
  if (method === 'GET' && pathname === '/api/inbox') {
    return sendJson(res, 200, store.state.inbox);
  }
  const inboxMatch = pathname.match(/^\/api\/inbox\/([a-z0-9-]+)$/i);
  if (inboxMatch && method === 'PATCH') {
    const item = store.state.inbox.find((i) => i.id === inboxMatch[1]);
    if (!item) return sendJson(res, 404, { error: 'Inbox item not found' });
    const body = await readJsonBody(req);
    if (typeof body.status === 'string') item.status = body.status;
    if (typeof body.reply === 'string') {
      item.reply = body.reply;
      item.status = 'replied';
      store.addMessage({
        projectId: item.projectId || 'awlad-demo',
        channel: item.agentId,
        sender: 'ambassador',
        recipient: item.agentId,
        content: `[Reply to "${item.title}"]: ${body.reply}`,
      });
    }
    store.saveState();
    store.emitEvent('inbox', item);
    return sendJson(res, 200, item);
  }

  // Proactive Manual Trigger
  if (method === 'POST' && pathname === '/api/proactive/run') {
    const body = await readJsonBody(req);
    const result = await proactive.runCycle(body || {});
    return sendJson(res, 200, result);
  }

  // Approvals & Permissions
  if (method === 'GET' && pathname === '/api/approvals') {
    return sendJson(res, 200, auth.listApprovals());
  }
  if (method === 'POST' && pathname === '/api/approvals') {
    const body = await readJsonBody(req);
    return sendJson(res, 201, auth.createApprovalRequest(body));
  }
  const apprDecideMatch = pathname.match(/^\/api\/approvals\/([a-z0-9-]+)\/decide$/i);
  if (apprDecideMatch && method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, auth.decideApproval(apprDecideMatch[1], body));
  }
  const grantRevokeMatch = pathname.match(/^\/api\/grants\/([a-z0-9-]+)\/revoke$/i);
  if (grantRevokeMatch && method === 'POST') {
    return sendJson(res, 200, auth.revokeGrant(grantRevokeMatch[1]));
  }

  // Audit Log
  if (method === 'GET' && pathname === '/api/audit') {
    return sendJson(res, 200, {
      entries: auth.getAuditLog(200),
      integrity: auth.verifyAuditChain(),
    });
  }

  // Integrations
  if (method === 'GET' && pathname === '/api/integrations') {
    return sendJson(res, 200, integrations.getStatus());
  }
  if (method === 'POST' && pathname === '/api/integrations/github/verify') {
    return sendJson(res, 200, await integrations.verifyGithub());
  }
  if (method === 'POST' && pathname === '/api/integrations/vercel/verify') {
    return sendJson(res, 200, await integrations.verifyVercel());
  }
  if (method === 'POST' && pathname === '/api/integrations/supabase/verify') {
    return sendJson(res, 200, await integrations.verifySupabase());
  }

  return sendJson(res, 404, { error: 'API endpoint not found' });
}

async function handleRequest(req, res) {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await ensureHydrated();
      try {
        return await handleApi(req, res, url);
      } finally {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          await supabaseDb.flushPending();
        }
      }
    }

    // Live Sandboxed Project Preview: /preview/<projectId>/... (protected when auth is enabled)
    const previewMatch = url.pathname.match(/^\/preview\/([a-z0-9-]+)(\/.*)?$/);
    if (previewMatch && req.method === 'GET') {
      if (!authSession.isAuthenticated(req)) {
        setSecurityHeaders(res);
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Authentication required.');
      }
      await ensureHydrated();
      const abs = workspace.resolvePreviewFile(previewMatch[1], previewMatch[2] || '/');
      if (!abs) {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<body style="background:#0b0f17;color:#94a3b8;font-family:sans-serif;padding:2rem;">No index.html yet in this project.</body>');
      }
      return serveFile(res, abs, { allowIframe: true });
    }

    // Static app assets from public/
    if (req.method === 'GET') {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const { abs } = safeResolve(PUBLIC_DIR, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return serveFile(res, abs);
      }
      return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    sendJson(res, 400, { error: err.message || 'Internal error' });
  }
}

const server = http.createServer(handleRequest);

if (require.main === module) {
  ensureHydrated().catch(() => {});
  proactive.start();
  server.listen(PORT, HOST, () => {
    console.log(`AWLAD ALTAHER (اولاد الطاهر) running at http://${HOST}:${PORT}`);
    console.log(`Agents ready: ${AGENT_LIST.map((a) => a.name).join(' & ')}`);
    console.log(`Database: ${supabaseDb.isEnabled() ? 'Supabase (persistent)' : 'Local filesystem (./data & ./projects)'}`);
    console.log(`Auth lock: ${authSession.isEnabled() ? 'ENABLED (AMBASSADOR_PASSWORD set)' : 'DISABLED (set AMBASSADOR_PASSWORD in .env for public hosting)'}`);
    const anyKey = ['widaa', 'georgina'].some((id) => ai.hasConfiguredProvider(id));
    if (!anyKey) {
      console.log('Notice: No AI provider key configured yet. Open Settings in the UI or add keys to .env.');
    }
  });
}

module.exports = handleRequest;
module.exports.server = server;
module.exports.handleRequest = handleRequest;
