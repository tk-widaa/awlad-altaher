'use strict';

const fs = require('fs');
const path = require('path');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function appendJsonLine(filePath, obj) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, `${JSON.stringify(obj)}\n`, 'utf8');
}

function readJsonLines(filePath, limit = 500) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const slice = limit > 0 ? lines.slice(-limit) : lines;
  const out = [];
  for (const line of slice) {
    try {
      out.push(JSON.parse(line));
    } catch {
      // skip corrupted line safely
    }
  }
  return out;
}

/**
 * Validates and resolves a relative file path safely inside `rootDir`.
 * Rejects absolute paths, null bytes, Windows drive letters, and `..` escapes.
 */
function safeResolve(rootDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Invalid file path');
  }
  if (relPath.includes('\0')) {
    throw new Error('Null byte in path');
  }
  const normalized = relPath.replace(/\\/g, '/').trim();
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Absolute paths are not allowed: ${relPath}`);
  }
  const segments = normalized.split('/');
  if (segments.some((s) => s === '..')) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  const base = path.resolve(rootDir);
  const target = path.resolve(base, normalized);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error(`Path escapes workspace: ${relPath}`);
  }
  return { abs: target, rel: path.relative(base, target).replace(/\\/g, '/') };
}

function sanitizeSlug(input, fallback = 'default-site') {
  const cleaned = String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

module.exports = {
  ensureDir,
  readJson,
  writeJsonAtomic,
  appendJsonLine,
  readJsonLines,
  safeResolve,
  sanitizeSlug,
};
