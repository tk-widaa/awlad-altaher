'use strict';

const path = require('path');
const crypto = require('crypto');
const { readJson, writeJsonAtomic } = require('../utils/fs-safe');
const { DATA_DIR } = require('./store');

const MEMORIES_FILE = path.join(DATA_DIR, 'memories.json');

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[\s,.;:!?()[\]{}"'`\/\\\-_]+/)
    .filter((t) => t.length >= 2);
}

/**
 * Separate persistent memory per agent with lightweight lexical + importance + recency scoring.
 * Never dumps entire history into every prompt.
 */
class MemoryService {
  constructor(store) {
    this.store = store;
    this.db = null;
    const loaded = readJson(MEMORIES_FILE, {});
    this.data = {
      widaa: Array.isArray(loaded.widaa) ? loaded.widaa : [],
      georgina: Array.isArray(loaded.georgina) ? loaded.georgina : [],
    };
  }

  setDb(db) {
    this.db = db;
  }

  applyRemote(remote) {
    if (!remote || typeof remote !== 'object') return;
    this.data = {
      widaa: Array.isArray(remote.widaa) ? remote.widaa : [],
      georgina: Array.isArray(remote.georgina) ? remote.georgina : [],
    };
    writeJsonAtomic(MEMORIES_FILE, this.data);
  }

  _save() {
    writeJsonAtomic(MEMORIES_FILE, this.data);
    if (this.db) this.db.setBlob('memories', this.data);
  }

  list(agentId, { projectId = null, query = '' } = {}) {
    const items = this.data[agentId] || [];
    const qTokens = tokenize(query);
    return items
      .filter((m) => (!projectId || !m.projectId || m.projectId === projectId))
      .filter((m) => {
        if (!qTokens.length) return true;
        const hay = m.content.toLowerCase();
        return qTokens.some((t) => hay.includes(t));
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  add(agentId, { type = 'decision', content, importance = 3, projectId = null }) {
    if (!this.data[agentId] || !content || !String(content).trim()) return null;
    const clean = String(content).trim().slice(0, 1200);
    // Deduplicate near-identical entries
    const exists = this.data[agentId].some(
      (m) => m.content.toLowerCase() === clean.toLowerCase() && m.projectId === projectId
    );
    if (exists) return null;

    const record = {
      id: crypto.randomUUID(),
      agentId,
      projectId,
      type,
      content: clean,
      importance: Math.min(5, Math.max(1, Number(importance) || 3)),
      keywords: [...new Set(tokenize(clean))].slice(0, 20),
      createdAt: new Date().toISOString(),
    };
    this.data[agentId].unshift(record);
    if (this.data[agentId].length > 300) {
      this.data[agentId] = this.data[agentId].slice(0, 300);
    }
    this._save();
    this.store.emitEvent('memory', { agentId, record });
    return record;
  }

  delete(agentId, memoryId) {
    if (!this.data[agentId]) return false;
    const before = this.data[agentId].length;
    this.data[agentId] = this.data[agentId].filter((m) => m.id !== memoryId);
    if (this.data[agentId].length !== before) {
      this._save();
      this.store.emitEvent('memory_deleted', { agentId, memoryId });
      return true;
    }
    return false;
  }

  retrieveRelevant(agentId, query, { projectId = null, limit = 6 } = {}) {
    const items = this.data[agentId] || [];
    if (!items.length) return [];
    const qTokens = new Set(tokenize(query));
    const now = Date.now();

    const scored = items.map((m) => {
      let score = m.importance * 1.5;
      if (projectId && m.projectId === projectId) score += 4;
      for (const kw of m.keywords || []) {
        if (qTokens.has(kw)) score += 3;
      }
      const ageDays = (now - new Date(m.createdAt).getTime()) / (1000 * 60 * 60 * 24);
      score += Math.max(0, 2 - ageDays / 15);
      return { m, score };
    });

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.m);
  }

  formatForPrompt(agentId, query, projectId = null) {
    const hits = this.retrieveRelevant(agentId, query, { projectId, limit: 6 });
    if (!hits.length) return '';
    return `\n### Your Relevant Persistent Memories\n${hits
      .map((m) => `- [${m.type}, p${m.importance}] ${m.content}`)
      .join('\n')}\n`;
  }
}

module.exports = { MemoryService };
