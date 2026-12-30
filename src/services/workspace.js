'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensureDir, readJson, writeJsonAtomic, safeResolve, sanitizeSlug } = require('../utils/fs-safe');
const { getProjectsDir } = require('../utils/paths');
const { buildZipBuffer } = require('../utils/zip');
const { DATA_DIR } = require('./store');

const PROJECTS_ROOT = getProjectsDir();
const META_FILE = path.join(DATA_DIR, 'workspace-meta.json');
const MAX_FILE_BYTES = Number(process.env.MAX_FILE_BYTES) || 300 * 1024;
const MAX_FILES_PER_RUN = Number(process.env.MAX_FILES_PER_RUN) || 40;

function sha256(content) {
  return crypto.createHash('sha256').update(String(content), 'utf8').digest('hex').slice(0, 16);
}

class WorkspaceService {
  constructor(store, auth) {
    this.store = store;
    this.auth = auth;
    this.db = null;
    ensureDir(PROJECTS_ROOT);
    this.meta = readJson(META_FILE, { files: {}, history: {} });
    // Ensure default project directory exists
    this.ensureProjectDir('awlad-demo');
  }

  setDb(db) {
    this.db = db;
  }

  applyRemote(remoteMeta, remoteFiles) {
    if (remoteMeta && typeof remoteMeta === 'object') {
      this.meta = {
        files: remoteMeta.files || {},
        history: remoteMeta.history || {},
      };
      writeJsonAtomic(META_FILE, this.meta);
    }
    if (Array.isArray(remoteFiles)) {
      for (const row of remoteFiles) {
        try {
          const root = this.ensureProjectDir(row.project_id);
          const { abs, rel } = safeResolve(root, row.path);
          ensureDir(path.dirname(abs));
          fs.writeFileSync(abs, String(row.content ?? ''), 'utf8');
          const key = this._metaKey(row.project_id, rel);
          this.meta.files[key] = {
            ...(this.meta.files[key] || {}),
            lastEditedBy: row.last_edited_by || 'system',
            manualLock: Boolean(row.manual_lock),
            version: row.version || 1,
            hash: sha256(row.content ?? ''),
            updatedAt: row.updated_at || new Date().toISOString(),
          };
        } catch {
          // skip invalid row safely
        }
      }
      writeJsonAtomic(META_FILE, this.meta);
    }
  }

  _saveMeta() {
    writeJsonAtomic(META_FILE, this.meta);
    if (this.db) this.db.setBlob('workspace-meta', this.meta);
  }

  getProjectDir(projectId) {
    const slug = sanitizeSlug(projectId);
    return path.join(PROJECTS_ROOT, slug);
  }

  ensureProjectDir(projectId) {
    const dir = this.getProjectDir(projectId);
    ensureDir(dir);
    return dir;
  }

  listProjects() {
    return this.store.state.projects;
  }

  createProject({ name, description = '', language = 'ar', id = '' }) {
    const slug = sanitizeSlug(id || name, `site-${Date.now().toString(36)}`);
    if (this.store.state.projects.some((p) => p.id === slug)) {
      throw new Error(`Project "${slug}" already exists.`);
    }
    const project = {
      id: slug,
      name: String(name || slug).trim().slice(0, 80),
      description: String(description || '').trim().slice(0, 400),
      language: language === 'en' ? 'en' : 'ar',
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.store.state.projects.unshift(project);
    this.store.saveState();
    this.ensureProjectDir(slug);
    this.auth.logAudit({
      actor: 'ambassador',
      action: 'project.created',
      target: slug,
      details: { name: project.name, language: project.language },
    });
    this.store.emitEvent('project', project);
    return project;
  }

  _metaKey(projectId, relPath) {
    return `${sanitizeSlug(projectId)}::${relPath}`;
  }

  listFiles(projectId) {
    const root = this.ensureProjectDir(projectId);
    const out = [];
    const walk = (dir) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
        if (entry.name === 'node_modules') continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
        } else {
          const rel = path.relative(root, abs).replace(/\\/g, '/');
          const stat = fs.statSync(abs);
          const m = this.meta.files[this._metaKey(projectId, rel)] || {};
          out.push({
            path: rel,
            size: stat.size,
            updatedAt: stat.mtime.toISOString(),
            lastEditedBy: m.lastEditedBy || 'unknown',
            manualLock: Boolean(m.manualLock),
            version: m.version || 1,
          });
        }
      }
    };
    walk(root);
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  readFile(projectId, relPath) {
    const root = this.ensureProjectDir(projectId);
    const { abs, rel } = safeResolve(root, relPath);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      throw new Error(`File not found: ${rel}`);
    }
    const content = fs.readFileSync(abs, 'utf8');
    const m = this.meta.files[this._metaKey(projectId, rel)] || {};
    return {
      path: rel,
      content,
      lastEditedBy: m.lastEditedBy || 'unknown',
      manualLock: Boolean(m.manualLock),
      version: m.version || 1,
      hash: sha256(content),
    };
  }

  readAllTextFiles(projectId, maxFiles = 30, maxTotalBytes = 120000) {
    const files = this.listFiles(projectId);
    const result = [];
    let usedBytes = 0;
    for (const f of files.slice(0, maxFiles)) {
      if (/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|pdf|zip)$/i.test(f.path)) continue;
      if (usedBytes >= maxTotalBytes) break;
      try {
        const data = this.readFile(projectId, f.path);
        const slice = data.content.slice(0, Math.min(data.content.length, 30000));
        usedBytes += Buffer.byteLength(slice, 'utf8');
        result.push({ path: data.path, content: slice });
      } catch {
        // skip unreadable file
      }
    }
    return result;
  }

  createFolder(projectId, relPath) {
    const root = this.ensureProjectDir(projectId);
    const { abs, rel } = safeResolve(root, relPath);
    ensureDir(abs);
    this.store.emitEvent('file_changed', { projectId, path: rel, kind: 'folder' });
    return { path: rel };
  }

  /**
   * Writes a project file with path-traversal protection, size limits, version history,
   * and manual-edit conflict protection (agents cannot silently overwrite manual edits).
   */
  writeFile(projectId, relPath, content, { actor = 'ambassador', force = false } = {}) {
    const root = this.ensureProjectDir(projectId);
    const { abs, rel } = safeResolve(root, relPath);
    const bytes = Buffer.byteLength(String(content), 'utf8');
    if (bytes > MAX_FILE_BYTES) {
      throw new Error(`File "${rel}" exceeds MAX_FILE_BYTES (${MAX_FILE_BYTES}).`);
    }

    const key = this._metaKey(projectId, rel);
    const prevMeta = this.meta.files[key];
    const existed = fs.existsSync(abs);
    const prevContent = existed ? fs.readFileSync(abs, 'utf8') : null;

    if (
      existed &&
      actor !== 'ambassador' &&
      prevMeta?.lastEditedBy === 'ambassador' &&
      prevMeta?.manualLock &&
      !force
    ) {
      return {
        skipped: true,
        conflict: true,
        path: rel,
        reason: 'File has protected manual edits by the Ambassador. Confirm overwrite before replacing.',
      };
    }

    // Store snapshot for diff/undo history
    if (prevContent !== null && prevContent !== content) {
      if (!Array.isArray(this.meta.history[key])) this.meta.history[key] = [];
      this.meta.history[key].unshift({
        version: prevMeta?.version || 1,
        actor: prevMeta?.lastEditedBy || 'unknown',
        timestamp: new Date().toISOString(),
        content: prevContent.slice(0, 120000),
      });
      this.meta.history[key] = this.meta.history[key].slice(0, 10);
    }

    ensureDir(path.dirname(abs));
    fs.writeFileSync(abs, String(content), 'utf8');

    const version = (prevMeta?.version || 0) + 1;
    this.meta.files[key] = {
      lastEditedBy: actor,
      manualLock: actor === 'ambassador',
      version,
      hash: sha256(content),
      updatedAt: new Date().toISOString(),
    };
    this._saveMeta();
    if (this.db) {
      this.db.upsertProjectFile({
        projectId: sanitizeSlug(projectId),
        path: rel,
        content,
        lastEditedBy: actor,
        manualLock: actor === 'ambassador',
        version,
      });
    }

    const project = this.store.state.projects.find((p) => p.id === projectId);
    if (project) {
      project.updatedAt = new Date().toISOString();
      this.store.saveState();
    }

    this.store.emitEvent('file_changed', {
      projectId,
      path: rel,
      actor,
      version,
      bytes,
      previousContent: prevContent,
    });

    return { skipped: false, conflict: false, path: rel, version, bytes };
  }

  writeAgentFiles(projectId, actor, files, { force = false } = {}) {
    const written = [];
    const conflicts = [];
    for (const f of (Array.isArray(files) ? files : []).slice(0, MAX_FILES_PER_RUN)) {
      if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') continue;
      try {
        const res = this.writeFile(projectId, f.path, f.content, { actor, force });
        if (res.conflict) {
          conflicts.push({ path: res.path, content: f.content, reason: res.reason });
        } else if (!res.skipped) {
          written.push(res.path);
        }
      } catch (err) {
        conflicts.push({ path: f.path, content: '', reason: err.message });
      }
    }
    return { written, conflicts };
  }

  deleteFile(projectId, relPath, { actor = 'ambassador' } = {}) {
    const root = this.ensureProjectDir(projectId);
    const { abs, rel } = safeResolve(root, relPath);
    if (!fs.existsSync(abs)) throw new Error(`File not found: ${rel}`);
    fs.rmSync(abs, { recursive: true, force: false });
    delete this.meta.files[this._metaKey(projectId, rel)];
    this._saveMeta();
    if (this.db) this.db.deleteProjectFile(sanitizeSlug(projectId), rel);
    this.auth.logAudit({ actor, action: 'file.deleted', target: `${projectId}/${rel}` });
    this.store.emitEvent('file_deleted', { projectId, path: rel, actor });
    return { deleted: rel };
  }

  getHistory(projectId, relPath) {
    const key = this._metaKey(projectId, relPath.replace(/\\/g, '/'));
    return this.meta.history[key] || [];
  }

  search(projectId, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const matches = [];
    for (const f of this.listFiles(projectId)) {
      if (f.size > MAX_FILE_BYTES) continue;
      try {
        const { content } = this.readFile(projectId, f.path);
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(q)) {
            matches.push({ path: f.path, line: i + 1, text: lines[i].trim().slice(0, 180) });
            if (matches.length >= 100) return matches;
          }
        }
      } catch {
        // skip
      }
    }
    return matches;
  }

  unlockFile(projectId, relPath) {
    const key = this._metaKey(projectId, relPath.replace(/\\/g, '/'));
    if (this.meta.files[key]) {
      this.meta.files[key].manualLock = false;
      this._saveMeta();
      return { path: relPath, manualLock: false };
    }
    return { path: relPath, manualLock: false };
  }

  resolvePreviewFile(projectId, subPath) {
    const root = this.ensureProjectDir(projectId);
    const cleaned = !subPath || subPath === '/' ? 'index.html' : subPath.replace(/^\/+/, '');
    const { abs } = safeResolve(root, cleaned);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) return null;
    return abs;
  }

  exportZipBuffer(projectId) {
    const root = this.ensureProjectDir(projectId);
    const files = this.listFiles(projectId);
    const entries = files.map((f) => {
      const { abs } = safeResolve(root, f.path);
      return {
        name: f.path,
        data: fs.readFileSync(abs),
      };
    });
    return {
      filename: `${sanitizeSlug(projectId)}.zip`,
      fileCount: entries.length,
      buffer: buildZipBuffer(entries),
    };
  }
}

module.exports = { WorkspaceService, PROJECTS_ROOT };
