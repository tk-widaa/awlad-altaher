'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

// Isolate ALL test writes inside a disposable temporary directory (never touches ./data or ./projects)
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'awlad-altaher-test-'));
process.env.AWLAD_DATA_DIR = path.join(TEST_ROOT, 'data');
process.env.AWLAD_PROJECTS_DIR = path.join(TEST_ROOT, 'projects');
process.env.AWLAD_DISABLE_SUPABASE = '1';

test.after(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

const { safeResolve, sanitizeSlug } = require('../src/utils/fs-safe');
const { extractJsonObject } = require('../src/utils/json-extract');
const { buildZipBuffer } = require('../src/utils/zip');
const { getDataDir, getProjectsDir } = require('../src/utils/paths');
const { scanFiles } = require('../src/services/security-scanner');
const { AGENT_LIST, getAgent } = require('../src/agents');
const { Store } = require('../src/services/store');
const { AuthorizationService } = require('../src/services/authorization');
const { MemoryService } = require('../src/services/memory');
const { WorkspaceService } = require('../src/services/workspace');
const { isLegacyJwt, SupabaseDB } = require('../src/services/supabase-db');
const { AuthSessionService } = require('../src/services/auth-session');

test('SupabaseDB detects key formats cleanly and stays disabled in tests', () => {
  assert.equal(isLegacyJwt('sb_secret_abc123'), false);
  assert.equal(isLegacyJwt('eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.sig'), true);
  const db = new SupabaseDB();
  assert.equal(db.isEnabled(), false);
  assert.equal(db.getStatus().provider, 'local');
});

test('Tests run fully isolated in temporary directories', () => {
  assert.ok(getDataDir().startsWith(TEST_ROOT));
  assert.ok(getProjectsDir().startsWith(TEST_ROOT));
});

test('Exactly two consolidated agents exist: WIDAA and GEORGINA', () => {
  assert.equal(AGENT_LIST.length, 2);
  assert.equal(getAgent('widaa').id, 'widaa');
  assert.equal(getAgent('georgina').id, 'georgina');
  assert.equal(getAgent('harry'), null);
  assert.equal(getAgent('leonardo'), null);
  assert.equal(getAgent('othman'), null);
  assert.equal(getAgent('steve'), null);
});

test('safeResolve blocks traversal and absolute paths', () => {
  const root = path.join(os.tmpdir(), 'awlad-test-root');
  assert.throws(() => safeResolve(root, '../secret.txt'));
  assert.throws(() => safeResolve(root, '/etc/passwd'));
  assert.throws(() => safeResolve(root, 'C:\\Windows\\System32'));
  const ok = safeResolve(root, 'src/index.html');
  assert.equal(ok.rel, 'src/index.html');
});

test('sanitizeSlug produces clean URL-safe slugs', () => {
  assert.equal(sanitizeSlug('My Cool Site! 2026'), 'my-cool-site-2026');
  assert.equal(sanitizeSlug('!!!', 'fallback-id'), 'fallback-id');
});

test('extractJsonObject handles fenced blocks and preamble text', () => {
  const a = extractJsonObject('```json\n{"summary":"ok","files":[]}\n```');
  assert.equal(a.summary, 'ok');
  const b = extractJsonObject('Here is your result:\n{"reply":"مرحبا","askPartner":""}\nHope it helps!');
  assert.equal(b.reply, 'مرحبا');
});

test('buildZipBuffer produces valid ZIP signature and embeds files', () => {
  const zip = buildZipBuffer([
    { name: 'index.html', data: '<h1>Hello أولاد الطاهر</h1>' },
    { name: 'styles.css', data: 'body{background:#000}' },
  ]);
  // Local file header PK\x03\x04
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  // Contains filename & content bytes
  assert.ok(zip.includes(Buffer.from('index.html', 'utf8')));
  assert.ok(zip.includes(Buffer.from('styles.css', 'utf8')));
  // End of central directory signature PK\x05\x06 near end
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
  assert.equal(zip.readUInt16LE(zip.length - 12), 2);
});

test('WorkspaceService exports project ZIP cleanly', () => {
  const store = new Store();
  const auth = new AuthorizationService(store);
  const ws = new WorkspaceService(store, auth);
  ws.writeFile('awlad-demo', 'index.html', '<!doctype html><title>Test</title>', { actor: 'georgina' });
  const out = ws.exportZipBuffer('awlad-demo');
  assert.equal(out.filename, 'awlad-demo.zip');
  assert.equal(out.fileCount, 1);
  assert.equal(out.buffer.readUInt32LE(0), 0x04034b50);
});

test('static security scanner flags eval, document.write, innerHTML, and secrets', () => {
  const findings = scanFiles('demo', [
    {
      path: 'app.js',
      content: [
        'const k = "sk-1234567890abcdefghij1234";',
        'eval("1+1");',
        'document.write("hi");',
        'el.innerHTML = userInput;',
      ].join('\n'),
    },
  ]);
  const rules = new Set(findings.map((f) => f.ruleId));
  assert.ok(rules.has('SEC-001'));
  assert.ok(rules.has('SEC-002'));
  assert.ok(rules.has('SEC-003'));
  assert.ok(rules.has('SEC-004'));
});

test('Authorization engine enforces scopes, approvals, revocation, and hash-chained audit', () => {
  const store = new Store();
  const auth = new AuthorizationService(store);

  assert.throws(() => auth.assertPermitted({ agentId: 'georgina', scope: 'deploy_access', target: 'vercel' }));

  const req = auth.createApprovalRequest({
    requestingAgent: 'georgina',
    actionName: 'Deploy production site',
    reason: 'Release v1',
    targetSystem: 'vercel',
    requiredPermissions: ['deploy_access'],
    reversible: true,
  });

  auth.decideApproval(req.id, { decision: 'approved', note: 'Proceed' });
  const check = auth.assertPermitted({ agentId: 'georgina', scope: 'deploy_access', target: 'vercel' });
  assert.equal(check.allowed, true);

  // Other agent must not inherit permission
  assert.throws(() => auth.assertPermitted({ agentId: 'widaa', scope: 'deploy_access', target: 'vercel' }));

  // Revoke and re-check
  auth.decideApproval(req.id, { decision: 'revoked', note: 'Stop' });
  assert.throws(() => auth.assertPermitted({ agentId: 'georgina', scope: 'deploy_access', target: 'vercel' }));

  const integrity = auth.verifyAuditChain();
  assert.equal(integrity.valid, true);
});

test('MemoryService isolates agents and retrieves relevant items', () => {
  const store = new Store();
  const mem = new MemoryService(store);
  mem.add('widaa', { type: 'decision', content: 'Always enforce Supabase RLS on user tables', importance: 5 });
  mem.add('georgina', { type: 'preference', content: 'Use Cairo font for Arabic RTL dashboards', importance: 5 });

  const wHits = mem.retrieveRelevant('widaa', 'supabase rls security');
  assert.ok(wHits.some((m) => m.content.includes('RLS')));
  assert.ok(!wHits.some((m) => m.content.includes('Cairo')));
});

test('End-to-end HTTP API handles projects, file CRUD, search, scan, ZIP, approvals, and honest errors', async () => {
  const { server } = require('../server');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const bootRes = await fetch(`${base}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.equal(boot.agents.length, 2);

    // Create project
    const pRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Test Site', language: 'ar' }),
    });
    assert.equal(pRes.status, 201);
    const project = await pRes.json();

    // Folder + file write v1 + v2 (creates history)
    const fRes = await fetch(`${base}/api/projects/${project.id}/folder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'assets' }),
    });
    assert.equal(fRes.status, 201);

    await fetch(`${base}/api/projects/${project.id}/file`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'index.html', content: '<h1>v1</h1>' }),
    });
    await fetch(`${base}/api/projects/${project.id}/file`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'index.html', content: '<h1>v2</h1><script>eval("1")</script>' }),
    });

    // History has v1
    const hist = await (await fetch(`${base}/api/projects/${project.id}/history?path=index.html`)).json();
    assert.equal(hist.length, 1);
    assert.equal(hist[0].content, '<h1>v1</h1>');

    // Search finds v2
    const search = await (await fetch(`${base}/api/projects/${project.id}/search?q=eval`)).json();
    assert.equal(search.length, 1);

    // Security scan detects eval()
    const scan = await (await fetch(`${base}/api/projects/${project.id}/scan`, { method: 'POST' })).json();
    assert.ok(scan.findings.some((f) => f.ruleId === 'SEC-002'));

    // ZIP export works
    const zipRes = await fetch(`${base}/api/projects/${project.id}/export.zip`);
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get('content-type'), 'application/zip');
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);

    // Honest failures when external tokens are missing
    const origGh = process.env.GITHUB_TOKEN;
    const origVc = process.env.VERCEL_TOKEN;
    const origSb = process.env.SUPABASE_URL;
    delete process.env.GITHUB_TOKEN;
    delete process.env.VERCEL_TOKEN;
    delete process.env.SUPABASE_URL;
    try {
      const ghErr = await fetch(`${base}/api/projects/${project.id}/github/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo: 'tk-widaa/demo', ambassadorApproved: true }),
      });
      assert.equal(ghErr.status, 400);

      const vcErr = await fetch(`${base}/api/projects/${project.id}/vercel/deploy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ambassadorApproved: true }),
      });
      assert.equal(vcErr.status, 400);

      const sbErr = await fetch(`${base}/api/integrations/supabase/verify`, { method: 'POST' });
      assert.equal(sbErr.status, 400);
    } finally {
      if (origGh) process.env.GITHUB_TOKEN = origGh;
      if (origVc) process.env.VERCEL_TOKEN = origVc;
      if (origSb) process.env.SUPABASE_URL = origSb;
    }

    // Delete file
    const delRes = await fetch(`${base}/api/projects/${project.id}/file?path=index.html`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    // Audit chain intact
    const audit = await (await fetch(`${base}/api/audit`)).json();
    assert.equal(audit.integrity.valid, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('AuthSessionService enforces password, signed tokens, expiry/tampering, rate limits, and CSRF', async () => {
  const prevPw = process.env.AMBASSADOR_PASSWORD;
  const prevSec = process.env.SESSION_SECRET;
  process.env.AMBASSADOR_PASSWORD = 'strong-test-password-2026';
  process.env.SESSION_SECRET = '0123456789abcdef0123456789abcdef';

  try {
    const authSvc = new AuthSessionService();
    assert.equal(authSvc.isEnabled(), true);
    assert.equal(authSvc.verifyPassword('wrong'), false);
    assert.equal(authSvc.verifyPassword('strong-test-password-2026'), true);

    const token = authSvc.createToken();
    assert.equal(authSvc.verifyToken(token), true);
    assert.equal(authSvc.verifyToken(token + 'x'), false);
    assert.equal(authSvc.verifyToken('invalid.token'), false);

    // Rate limiting
    for (let i = 0; i < 8; i++) authSvc.recordFailure('1.2.3.4');
    assert.equal(authSvc.checkRateLimit('1.2.3.4').allowed, false);
    authSvc.clearFailures('1.2.3.4');
    assert.equal(authSvc.checkRateLimit('1.2.3.4').allowed, true);

    // Same-origin CSRF check
    assert.equal(authSvc.isSameOrigin({ headers: { host: 'awlad.vercel.app', origin: 'https://awlad.vercel.app' } }), true);
    assert.equal(authSvc.isSameOrigin({ headers: { host: 'awlad.vercel.app', origin: 'https://evil.example' } }), false);

    // HTTP-level gate check
    const { server } = require('../server');
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    try {
      const unauthBoot = await fetch(`${base}/api/bootstrap`);
      assert.equal(unauthBoot.status, 401);

      const unauthPrev = await fetch(`${base}/preview/awlad-demo/`);
      assert.equal(unauthPrev.status, 401);

      const status = await (await fetch(`${base}/api/auth/status`)).json();
      assert.equal(status.enabled, true);
      assert.equal(status.authenticated, false);

      const badLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'nope' }),
      });
      assert.equal(badLogin.status, 401);

      const csrfRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://attacker.example' },
        body: JSON.stringify({ password: 'strong-test-password-2026' }),
      });
      assert.equal(csrfRes.status, 403);

      const goodLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'strong-test-password-2026' }),
      });
      assert.equal(goodLogin.status, 200);
      const cookie = goodLogin.headers.get('set-cookie').split(';')[0];

      const authBoot = await fetch(`${base}/api/bootstrap`, { headers: { cookie } });
      assert.equal(authBoot.status, 200);
      assert.equal(authBoot.headers.get('x-frame-options'), 'DENY');
      assert.ok(authBoot.headers.get('content-security-policy'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    if (prevPw === undefined) delete process.env.AMBASSADOR_PASSWORD;
    else process.env.AMBASSADOR_PASSWORD = prevPw;
    if (prevSec === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSec;
  }
});
