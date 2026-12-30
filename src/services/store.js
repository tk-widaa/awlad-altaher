'use strict';

const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { ensureDir, readJson, writeJsonAtomic } = require('../utils/fs-safe');
const { getDataDir } = require('../utils/paths');

const DATA_DIR = getDataDir();
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

const DEFAULT_SETTINGS = {
  defaultProvider: process.env.AI_PROVIDER || 'anthropic',
  keys: {
    anthropic: '',
    openai: '',
    gemini: '',
    openrouter: '',
    custom: '',
  },
  customBaseUrl: process.env.CUSTOM_AI_BASE_URL || '',
  agents: {
    widaa: {
      provider: process.env.WIDAA_PROVIDER || process.env.AI_PROVIDER || 'anthropic',
      model: process.env.WIDAA_MODEL || '',
      temperature: 0.3,
      maxTokens: 6000,
    },
    georgina: {
      provider: process.env.GEORGINA_PROVIDER || process.env.AI_PROVIDER || 'anthropic',
      model: process.env.GEORGINA_MODEL || '',
      temperature: 0.45,
      maxTokens: 16000,
    },
  },
  budgets: {
    dailyTokenBudget: Number(process.env.DAILY_TOKEN_BUDGET) || 1000000,
    maxRunTokens: Number(process.env.MAX_RUN_TOKENS) || 32000,
    proactiveDailyTokenCap: Number(process.env.PROACTIVE_DAILY_TOKEN_CAP) || 100000,
  },
  proactive: {
    enabled: process.env.PROACTIVE_ENABLED === 'true',
    intervalMinutes: Math.max(5, Number(process.env.PROACTIVE_INTERVAL_MINUTES) || 60),
  },
  ui: {
    language: 'ar',
  },
};

function createDefaultState() {
  return {
    projects: [
      {
        id: 'awlad-demo',
        name: 'Default Workspace',
        nameAr: 'مساحة العمل الافتراضية',
        description: 'Ready for your first text-to-website build.',
        language: 'ar',
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    messages: [],
    runs: [],
    inbox: [],
    tasks: [],
    findings: [],
    usage: {
      day: todayKey(),
      tokensIn: 0,
      tokensOut: 0,
      proactiveTokens: 0,
      estimatedCostUsd: 0,
      history: [],
    },
    agentStatus: {
      widaa: { state: 'waiting', activity: '', updatedAt: new Date().toISOString() },
      georgina: { state: 'waiting', activity: '', updatedAt: new Date().toISOString() },
    },
  };
}

class Store extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(50);
    this.db = null;
    ensureDir(DATA_DIR);
    this.state = { ...createDefaultState(), ...readJson(STATE_FILE, {}) };
    this.settings = this._mergeSettings(readJson(SETTINGS_FILE, {}));
    this._ensureTodayUsage();
  }

  setDb(db) {
    this.db = db;
  }

  applyRemote(remoteState, remoteSettings) {
    if (remoteState && typeof remoteState === 'object') {
      this.state = { ...createDefaultState(), ...remoteState };
      this._ensureTodayUsage();
      writeJsonAtomic(STATE_FILE, this.state);
    }
    if (remoteSettings && typeof remoteSettings === 'object') {
      // Never overwrite local/env API keys from remote DB
      const { keys, ...safeRemote } = remoteSettings;
      this.settings = this._mergeSettings({ ...this.settings, ...safeRemote, keys: this.settings.keys });
      writeJsonAtomic(SETTINGS_FILE, this.settings);
    }
  }

  _mergeSettings(saved) {
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      keys: { ...DEFAULT_SETTINGS.keys, ...(saved.keys || {}) },
      agents: {
        widaa: { ...DEFAULT_SETTINGS.agents.widaa, ...(saved.agents?.widaa || {}) },
        georgina: { ...DEFAULT_SETTINGS.agents.georgina, ...(saved.agents?.georgina || {}) },
      },
      budgets: { ...DEFAULT_SETTINGS.budgets, ...(saved.budgets || {}) },
      proactive: { ...DEFAULT_SETTINGS.proactive, ...(saved.proactive || {}) },
      ui: { ...DEFAULT_SETTINGS.ui, ...(saved.ui || {}) },
    };
  }

  _ensureTodayUsage() {
    const key = todayKey();
    if (!this.state.usage || this.state.usage.day !== key) {
      if (this.state.usage?.day) {
        this.state.usage.history = [...(this.state.usage.history || []).slice(-30), {
          day: this.state.usage.day,
          tokensIn: this.state.usage.tokensIn || 0,
          tokensOut: this.state.usage.tokensOut || 0,
          estimatedCostUsd: this.state.usage.estimatedCostUsd || 0,
        }];
      }
      this.state.usage = {
        day: key,
        tokensIn: 0,
        tokensOut: 0,
        proactiveTokens: 0,
        estimatedCostUsd: 0,
        history: this.state.usage?.history || [],
      };
    }
  }

  saveState() {
    writeJsonAtomic(STATE_FILE, this.state);
    if (this.db) this.db.setBlob('state', this.state);
  }

  saveSettings() {
    writeJsonAtomic(SETTINGS_FILE, this.settings);
    if (this.db) {
      // Strip raw API keys before persisting settings to Supabase
      const { keys, ...safeSettings } = this.settings;
      this.db.setBlob('settings', safeSettings);
    }
  }

  emitEvent(type, payload) {
    const event = {
      id: crypto.randomUUID(),
      type,
      payload,
      timestamp: new Date().toISOString(),
    };
    this.emit('event', event);
    return event;
  }

  setAgentStatus(agentId, state, activity = '') {
    if (!this.state.agentStatus[agentId]) return;
    this.state.agentStatus[agentId] = {
      state,
      activity,
      updatedAt: new Date().toISOString(),
    };
    this.emitEvent('agent_status', { agentId, ...this.state.agentStatus[agentId] });
  }

  addUsage({ tokensIn = 0, tokensOut = 0, estimatedCostUsd = 0, proactive = false }) {
    this._ensureTodayUsage();
    this.state.usage.tokensIn += tokensIn;
    this.state.usage.tokensOut += tokensOut;
    this.state.usage.estimatedCostUsd = Number((this.state.usage.estimatedCostUsd + estimatedCostUsd).toFixed(6));
    if (proactive) {
      this.state.usage.proactiveTokens += tokensIn + tokensOut;
    }
    this.saveState();
    this.emitEvent('usage', this.getUsageSnapshot());
  }

  getUsageSnapshot() {
    this._ensureTodayUsage();
    const total = this.state.usage.tokensIn + this.state.usage.tokensOut;
    return {
      ...this.state.usage,
      totalTokens: total,
      dailyLimit: this.settings.budgets.dailyTokenBudget,
      proactiveCap: this.settings.budgets.proactiveDailyTokenCap,
      remainingTokens: Math.max(0, this.settings.budgets.dailyTokenBudget - total),
    };
  }

  getEffectiveApiKey(provider) {
    const envMap = {
      anthropic: process.env.ANTHROPIC_API_KEY,
      openai: process.env.OPENAI_API_KEY,
      gemini: process.env.GEMINI_API_KEY,
      openrouter: process.env.OPENROUTER_API_KEY,
      custom: process.env.CUSTOM_AI_API_KEY,
    };
    return (this.settings.keys[provider] || envMap[provider] || '').trim();
  }

  getPublicSettings() {
    return {
      defaultProvider: this.settings.defaultProvider,
      customBaseUrl: this.settings.customBaseUrl || process.env.CUSTOM_AI_BASE_URL || '',
      providersConfigured: {
        anthropic: Boolean(this.getEffectiveApiKey('anthropic')),
        openai: Boolean(this.getEffectiveApiKey('openai')),
        gemini: Boolean(this.getEffectiveApiKey('gemini')),
        openrouter: Boolean(this.getEffectiveApiKey('openrouter')),
        custom: Boolean((this.settings.customBaseUrl || process.env.CUSTOM_AI_BASE_URL || '').trim()),
      },
      agents: this.settings.agents,
      budgets: this.settings.budgets,
      proactive: this.settings.proactive,
      ui: this.settings.ui,
    };
  }

  updateSettings(patch) {
    if (patch.defaultProvider) this.settings.defaultProvider = String(patch.defaultProvider);
    if (typeof patch.customBaseUrl === 'string') this.settings.customBaseUrl = patch.customBaseUrl.trim();
    if (patch.keys && typeof patch.keys === 'object') {
      for (const k of ['anthropic', 'openai', 'gemini', 'openrouter', 'custom']) {
        if (typeof patch.keys[k] === 'string' && patch.keys[k] !== '********') {
          this.settings.keys[k] = patch.keys[k].trim();
        }
      }
    }
    if (patch.agents && typeof patch.agents === 'object') {
      for (const id of ['widaa', 'georgina']) {
        if (!patch.agents[id]) continue;
        const a = patch.agents[id];
        if (typeof a.provider === 'string') this.settings.agents[id].provider = a.provider;
        if (typeof a.model === 'string') this.settings.agents[id].model = a.model.trim();
        if (typeof a.temperature === 'number') {
          this.settings.agents[id].temperature = Math.min(1, Math.max(0, a.temperature));
        }
        if (typeof a.maxTokens === 'number') {
          this.settings.agents[id].maxTokens = Math.min(32000, Math.max(512, Math.floor(a.maxTokens)));
        }
      }
    }
    if (patch.budgets && typeof patch.budgets === 'object') {
      if (Number(patch.budgets.dailyTokenBudget) > 0) {
        this.settings.budgets.dailyTokenBudget = Math.floor(Number(patch.budgets.dailyTokenBudget));
      }
      if (Number(patch.budgets.maxRunTokens) > 0) {
        this.settings.budgets.maxRunTokens = Math.floor(Number(patch.budgets.maxRunTokens));
      }
      if (Number(patch.budgets.proactiveDailyTokenCap) >= 0) {
        this.settings.budgets.proactiveDailyTokenCap = Math.floor(Number(patch.budgets.proactiveDailyTokenCap));
      }
    }
    if (patch.proactive && typeof patch.proactive === 'object') {
      if (typeof patch.proactive.enabled === 'boolean') {
        this.settings.proactive.enabled = patch.proactive.enabled;
      }
      if (Number(patch.proactive.intervalMinutes) >= 5) {
        this.settings.proactive.intervalMinutes = Math.floor(Number(patch.proactive.intervalMinutes));
      }
    }
    if (patch.ui && (patch.ui.language === 'ar' || patch.ui.language === 'en')) {
      this.settings.ui.language = patch.ui.language;
    }
    this.saveSettings();
    this.emitEvent('settings', this.getPublicSettings());
    return this.getPublicSettings();
  }

  addMessage(msg) {
    const record = {
      id: crypto.randomUUID(),
      projectId: msg.projectId || 'awlad-demo',
      runId: msg.runId || null,
      channel: msg.channel || 'team',
      sender: msg.sender,
      recipient: msg.recipient || 'ambassador',
      messageType: msg.messageType || 'chat',
      content: msg.content,
      metadata: msg.metadata || {},
      createdAt: new Date().toISOString(),
    };
    this.state.messages.push(record);
    if (this.state.messages.length > 600) {
      this.state.messages = this.state.messages.slice(-600);
    }
    this.saveState();
    this.emitEvent('message', record);
    return record;
  }

  addInboxItem(item) {
    const record = {
      id: crypto.randomUUID(),
      projectId: item.projectId || null,
      agentId: item.agentId,
      itemType: item.itemType || 'recommendation',
      priority: item.priority || 'normal',
      title: item.title,
      body: item.body,
      status: 'unread',
      reply: null,
      createdAt: new Date().toISOString(),
    };
    this.state.inbox.unshift(record);
    if (this.state.inbox.length > 200) this.state.inbox = this.state.inbox.slice(0, 200);
    this.saveState();
    this.emitEvent('inbox', record);
    return record;
  }

  upsertTask(task) {
    const idx = this.state.tasks.findIndex((t) => t.id === task.id);
    if (idx === -1) {
      const record = {
        id: task.id || crypto.randomUUID(),
        projectId: task.projectId || 'awlad-demo',
        agentId: task.agentId,
        title: task.title,
        status: task.status || 'queued',
        notes: task.notes || '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      this.state.tasks.unshift(record);
      if (this.state.tasks.length > 200) this.state.tasks = this.state.tasks.slice(0, 200);
      this.saveState();
      this.emitEvent('task', record);
      return record;
    }
    this.state.tasks[idx] = {
      ...this.state.tasks[idx],
      ...task,
      updatedAt: new Date().toISOString(),
    };
    this.saveState();
    this.emitEvent('task', this.state.tasks[idx]);
    return this.state.tasks[idx];
  }

  addRun(run) {
    this.state.runs.unshift(run);
    if (this.state.runs.length > 150) this.state.runs = this.state.runs.slice(0, 150);
    this.saveState();
    this.emitEvent('run', run);
    return run;
  }

  updateRun(id, patch) {
    const r = this.state.runs.find((x) => x.id === id);
    if (!r) return null;
    Object.assign(r, patch);
    this.saveState();
    this.emitEvent('run', r);
    return r;
  }

  setFindingsForProject(projectId, findings) {
    this.state.findings = [
      ...this.state.findings.filter((f) => f.projectId !== projectId),
      ...findings,
    ].slice(-400);
    this.saveState();
    this.emitEvent('findings', { projectId, findings });
  }
}

module.exports = { Store, DATA_DIR };
