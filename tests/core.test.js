'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const { safeResolve, sanitizeSlug } = require('../src/utils/fs-safe');
const { extractJsonObject } = require('../src/utils/json-extract');
const { scanFiles } = require('../src/services/security-scanner');
const { AGENT_LIST, getAgent } = require('../src/agents');
const { Store } = require('../src/services/store');
const { AuthorizationService } = require('../src/services/authorization');
const { MemoryService } = require('../src/services/memory');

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
