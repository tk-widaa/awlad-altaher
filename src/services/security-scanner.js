'use strict';

const crypto = require('crypto');

const RULES = [
  {
    id: 'SEC-001',
    severity: 'critical',
    title: 'Potential hardcoded secret or API key',
    recommendation: 'Move secrets to server-side environment variables (.env) and rotate any exposed key.',
    regex: /(?:sk-[a-zA-Z0-9_-]{20,}|AKIA[0-9A-Z]{16}|ghp_[a-zA-Z0-9]{25,}|xox[baprs]-[a-zA-Z0-9-]{15,}|AIza[0-9A-Za-z_-]{30,})/,
  },
  {
    id: 'SEC-002',
    severity: 'high',
    title: 'Dynamic code execution detected (eval / new Function)',
    recommendation: 'Remove eval() / new Function() and replace with safe parsing or explicit logic.',
    regex: /\b(?:eval\s*\(|new\s+Function\s*\()/,
  },
  {
    id: 'SEC-003',
    severity: 'high',
    title: 'document.write() usage detected',
    recommendation: 'Use DOM creation APIs (document.createElement / textContent) to prevent XSS.',
    regex: /\bdocument\.write\s*\(/,
  },
  {
    id: 'SEC-004',
    severity: 'medium',
    title: 'innerHTML assignment detected — verify escaping',
    recommendation: 'Prefer textContent or strictly escape all dynamic values before assigning to innerHTML.',
    regex: /\.innerHTML\s*=/,
  },
  {
    id: 'SEC-005',
    severity: 'medium',
    title: 'Possible SQL string concatenation',
    recommendation: 'Use parameterized queries / prepared statements instead of interpolating variables into SQL.',
    regex: /(?:SELECT|INSERT|UPDATE|DELETE)\b[^;\n]{0,80}(?:\$\{|\+\s*[a-zA-Z_])/i,
  },
  {
    id: 'SEC-006',
    severity: 'low',
    title: 'target="_blank" link without rel="noopener"',
    recommendation: 'Add rel="noopener noreferrer" to external target="_blank" anchor tags.',
    regex: /target=["']_blank["'](?![^>]*rel=["'][^"']*noopener)/i,
  },
  {
    id: 'SEC-007',
    severity: 'low',
    title: 'Unencrypted http:// resource reference',
    recommendation: 'Use https:// for external assets and APIs (except localhost/127.0.0.1).',
    regex: /http:\/\/(?!localhost|127\.0\.0\.1|www\.w3\.org)[a-z0-9.-]+/i,
  },
];

const TEXT_EXT = /\.(html?|css|js|mjs|cjs|ts|tsx|jsx|sql|php|py|json|env)$/i;

/**
 * Deterministic static security scanner (zero AI token cost).
 */
function scanFiles(projectId, files) {
  const findings = [];
  for (const file of files) {
    if (!TEXT_EXT.test(file.path)) continue;
    const lines = String(file.content || '').split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      for (const rule of RULES) {
        if (rule.regex.test(line)) {
          findings.push({
            id: crypto.randomUUID(),
            projectId,
            source: 'static_scanner',
            severity: rule.severity,
            filePath: file.path,
            lineNumber: idx + 1,
            ruleId: rule.id,
            title: rule.title,
            recommendation: rule.recommendation,
            snippet: line.trim().slice(0, 140),
            resolved: false,
            createdAt: new Date().toISOString(),
          });
        }
      }
    }
  }
  return findings;
}

module.exports = { scanFiles };
