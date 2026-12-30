'use strict';

const { getAgent, JSON_CHAT_CONTRACT } = require('../agents');
const { extractJsonObject } = require('../utils/json-extract');

/**
 * Budget-guarded proactive activity scheduler.
 * Disabled by default until enabled by the Ambassador AND a real AI provider is configured.
 * Zero spam, zero fabricated alerts.
 */
class ProactiveService {
  constructor({ store, ai, memory, workspace, auth }) {
    this.store = store;
    this.ai = ai;
    this.memory = memory;
    this.workspace = workspace;
    this.auth = auth;
    this.timer = null;
    this.lastRunAt = null;
    this.running = false;
  }

  start() {
    this.stop();
    const intervalMs = Math.max(5, this.store.settings.proactive.intervalMinutes || 60) * 60 * 1000;
    this.timer = setInterval(() => {
      if (this.store.settings.proactive.enabled) {
        this.runCycle().catch(() => {});
      }
    }, intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runCycle({ agentId = null, projectId = null } = {}) {
    if (this.running) return { skipped: true, reason: 'Proactive cycle already running' };
    this.running = true;
    try {
      const targetProject = projectId || this.store.state.projects[0]?.id || 'awlad-demo';
      const targetAgent = agentId || (Math.random() < 0.5 ? 'widaa' : 'georgina');
      if (!this.ai.hasConfiguredProvider(targetAgent)) {
        return { skipped: true, reason: `No API key configured for ${targetAgent}` };
      }

      const files = this.workspace.listFiles(targetProject).map((f) => f.path);
      if (!files.length) {
        return { skipped: true, reason: 'Workspace is empty — nothing meaningful to review yet.' };
      }

      const findings = this.store.state.findings.filter((f) => f.projectId === targetProject);
      const agent = getAgent(targetAgent);
      const mem = this.memory.formatForPrompt(targetAgent, targetProject, targetProject);

      const prompt = `Proactive review check for project "${targetProject}".
Files: ${files.slice(0, 30).join(', ')}
Current static security findings: ${findings.length} (${findings.slice(0, 5).map((f) => f.title).join('; ') || 'none'})

Only report a genuinely useful, concrete engineering insight, risk, or improvement opportunity. Do not invent issues.`;

      const res = await this.ai.complete({
        agentId: targetAgent,
        system: `${agent.baseSystemPrompt}\n${mem}\n${JSON_CHAT_CONTRACT}`,
        messages: [{ role: 'user', content: prompt }],
        maxTokensOverride: 900,
        proactive: true,
      });

      const parsed = extractJsonObject(res.text);
      const body = String(parsed.reply || parsed.suggestedAction || '').trim();
      if (body) {
        const item = this.store.addInboxItem({
          projectId: targetProject,
          agentId: targetAgent,
          itemType: findings.length && targetAgent === 'widaa' ? 'alert' : 'recommendation',
          priority: findings.some((f) => f.severity === 'critical' || f.severity === 'high') ? 'high' : 'normal',
          title: `${agent.name}: Proactive review on ${targetProject}`,
          body,
        });
        this.auth.logAudit({
          actor: targetAgent,
          action: 'proactive.insight',
          target: targetProject,
          details: { inboxId: item.id },
        });
        this.lastRunAt = new Date().toISOString();
        return { skipped: false, item };
      }
      return { skipped: true, reason: 'No actionable insight returned.' };
    } finally {
      this.running = false;
    }
  }
}

module.exports = { ProactiveService };
