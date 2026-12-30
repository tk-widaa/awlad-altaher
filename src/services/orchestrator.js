'use strict';

const crypto = require('crypto');
const { getAgent, JSON_FILE_CONTRACT, JSON_CHAT_CONTRACT } = require('../agents');
const { extractJsonObject } = require('../utils/json-extract');
const { scanFiles } = require('./security-scanner');

class OrchestratorService {
  constructor({ store, ai, memory, auth, workspace }) {
    this.store = store;
    this.ai = ai;
    this.memory = memory;
    this.auth = auth;
    this.workspace = workspace;
    this.activeControllers = new Map();
  }

  abortRun(runId) {
    const ctrl = this.activeControllers.get(runId);
    if (!ctrl) return false;
    ctrl.abort();
    this.activeControllers.delete(runId);
    this.store.updateRun(runId, { status: 'aborted', completedAt: new Date().toISOString() });
    this.auth.logAudit({ actor: 'ambassador', action: 'run.aborted', target: runId });
    return true;
  }

  _persistMemories(agentId, projectId, items) {
    if (!Array.isArray(items)) return;
    for (const m of items.slice(0, 6)) {
      if (m && m.content) {
        this.memory.add(agentId, {
          type: m.type || 'decision',
          importance: m.importance || 3,
          content: m.content,
          projectId,
        });
      }
    }
  }

  _persistApprovals(agentId, projectId, items) {
    if (!Array.isArray(items)) return;
    for (const a of items.slice(0, 4)) {
      if (a && a.actionName) {
        this.auth.createApprovalRequest({
          projectId,
          requestingAgent: agentId,
          actionName: a.actionName,
          reason: a.reason || '',
          targetSystem: a.targetSystem || 'external',
          description: a.description || '',
          expectedResult: a.expectedResult || '',
          risks: a.risks || '',
          requiredPermissions: a.requiredPermissions || [],
          reversible: a.reversible !== false,
          estimatedCostUsd: Number(a.estimatedCostUsd) || 0,
        });
      }
    }
  }

  _buildSystemPrompt(agentId, contract, contextQuery, projectId) {
    const agent = getAgent(agentId);
    const mem = this.memory.formatForPrompt(agentId, contextQuery, projectId);
    return `${agent.baseSystemPrompt}\n${mem}\n${contract}`;
  }

  async _invokeAgentJSON({ runId, agentId, stage, system, userPrompt, signal, proactive = false }) {
    this.store.setAgentStatus(agentId, 'working', stage);
    this.store.emitEvent('stream_start', { runId, agentId, stage });

    let streamBuf = '';
    const res = await this.ai.complete({
      agentId,
      system,
      messages: [{ role: 'user', content: userPrompt }],
      signal,
      proactive,
      onDelta: (delta) => {
        streamBuf += delta;
        this.store.emitEvent('stream_delta', { runId, agentId, stage, delta });
      },
    });

    this.store.emitEvent('stream_end', {
      runId,
      agentId,
      stage,
      tokensIn: res.tokensIn,
      tokensOut: res.tokensOut,
    });

    const parsed = extractJsonObject(res.text || streamBuf);
    return { parsed, usage: res };
  }

  /**
   * 1:1 Chat with WIDAA or GEORGINA (optionally triggering a partner handoff).
   */
  async chat({ agentId, projectId = 'awlad-demo', message }) {
    const agent = getAgent(agentId);
    if (!agent) throw new Error(`Unknown agent: ${agentId}`);
    const text = String(message || '').trim();
    if (!text) throw new Error('Message cannot be empty.');

    const runId = crypto.randomUUID();
    const controller = new AbortController();
    this.activeControllers.set(runId, controller);

    this.store.addMessage({
      projectId,
      runId,
      channel: agentId,
      sender: 'ambassador',
      recipient: agentId,
      content: text,
    });

    const run = this.store.addRun({
      id: runId,
      projectId,
      mode: 'chat',
      initiatedBy: 'ambassador',
      prompt: text,
      status: 'working',
      tokensIn: 0,
      tokensOut: 0,
      estimatedCostUsd: 0,
      summary: '',
      error: '',
      logs: [`Chat sent to ${agent.name}`],
      createdAt: new Date().toISOString(),
      completedAt: null,
    });

    try {
      const history = this.store.state.messages
        .filter((m) => m.channel === agentId && m.projectId === projectId)
        .slice(-10)
        .map((m) => `${m.sender.toUpperCase()}: ${m.content}`)
        .join('\n');

      const files = this.workspace.listFiles(projectId).map((f) => f.path).slice(0, 40);
      const userPrompt = `Active project: "${projectId}"
Workspace files: ${files.length ? files.join(', ') : '(empty)'}

Recent conversation:
${history}

Respond naturally to the Ambassador's latest message.`;

      const system = this._buildSystemPrompt(agentId, JSON_CHAT_CONTRACT, text, projectId);
      const { parsed, usage } = await this._invokeAgentJSON({
        runId,
        agentId,
        stage: `Replying in 1:1 chat`,
        system,
        userPrompt,
        signal: controller.signal,
      });

      const replyText = String(parsed.reply || '').trim() || 'No reply text returned.';
      this.store.addMessage({
        projectId,
        runId,
        channel: agentId,
        sender: agentId,
        recipient: 'ambassador',
        content: replyText,
      });

      if (parsed.askPartner && String(parsed.askPartner).trim()) {
        const partnerId = agentId === 'widaa' ? 'georgina' : 'widaa';
        this.store.addMessage({
          projectId,
          runId,
          channel: 'internal',
          sender: agentId,
          recipient: partnerId,
          messageType: 'handoff',
          content: String(parsed.askPartner).trim(),
        });
      }

      this._persistMemories(agentId, projectId, parsed.memories);
      this._persistApprovals(agentId, projectId, parsed.approvals);

      this.store.updateRun(runId, {
        status: 'done',
        tokensIn: usage.tokensIn,
        tokensOut: usage.tokensOut,
        estimatedCostUsd: usage.estimatedCostUsd,
        summary: replyText.slice(0, 180),
        completedAt: new Date().toISOString(),
      });
      this.store.setAgentStatus(agentId, 'online', '');
      return { runId, reply: replyText, parsed };
    } catch (err) {
      const status = controller.signal.aborted ? 'aborted' : 'failed';
      this.store.updateRun(runId, {
        status,
        error: err.message,
        completedAt: new Date().toISOString(),
      });
      this.store.setAgentStatus(agentId, 'waiting', '');
      throw err;
    } finally {
      this.activeControllers.delete(runId);
    }
  }

  /**
   * Group Discussion: Ambassador -> WIDAA & GEORGINA collaborate visibly.
   */
  async groupChat({ projectId = 'awlad-demo', message }) {
    const text = String(message || '').trim();
    if (!text) throw new Error('Message cannot be empty.');
    const runId = crypto.randomUUID();
    const controller = new AbortController();
    this.activeControllers.set(runId, controller);

    this.store.addMessage({
      projectId,
      runId,
      channel: 'team',
      sender: 'ambassador',
      recipient: 'team',
      content: text,
    });

    this.store.addRun({
      id: runId,
      projectId,
      mode: 'group',
      initiatedBy: 'ambassador',
      prompt: text,
      status: 'working',
      tokensIn: 0,
      tokensOut: 0,
      estimatedCostUsd: 0,
      summary: '',
      error: '',
      logs: ['Team meeting started'],
      createdAt: new Date().toISOString(),
      completedAt: null,
    });

    let totalIn = 0;
    let totalOut = 0;
    let totalCost = 0;

    try {
      const files = this.workspace.listFiles(projectId).map((f) => f.path).slice(0, 40);
      const widaaSys = this._buildSystemPrompt('widaa', JSON_CHAT_CONTRACT, text, projectId);
      const wRes = await this._invokeAgentJSON({
        runId,
        agentId: 'widaa',
        stage: 'Leading team discussion',
        system: widaaSys,
        userPrompt: `Team meeting on project "${projectId}" (files: ${files.join(', ') || 'empty'}).\nAmbassador asks: ${text}\n\nProvide your CEO/Architect/Security/DB perspective and explicitly pass questions/direction to Georgina if helpful.`,
        signal: controller.signal,
      });
      totalIn += wRes.usage.tokensIn;
      totalOut += wRes.usage.tokensOut;
      totalCost += wRes.usage.estimatedCostUsd;
      const wReply = String(wRes.parsed.reply || '');
      this.store.addMessage({
        projectId,
        runId,
        channel: 'team',
        sender: 'widaa',
        recipient: 'team',
        content: wReply,
      });
      this._persistMemories('widaa', projectId, wRes.parsed.memories);
      this._persistApprovals('widaa', projectId, wRes.parsed.approvals);

      const gSys = this._buildSystemPrompt('georgina', JSON_CHAT_CONTRACT, text, projectId);
      const gRes = await this._invokeAgentJSON({
        runId,
        agentId: 'georgina',
        stage: 'Responding in team discussion',
        system: gSys,
        userPrompt: `Team meeting on project "${projectId}" (files: ${files.join(', ') || 'empty'}).\nAmbassador asks: ${text}\nWIDAA said: ${wReply}\n\nProvide your UI/UX & Full-Stack perspective. Feel free to constructively challenge WIDAA where UX/engineering evidence supports it.`,
        signal: controller.signal,
      });
      totalIn += gRes.usage.tokensIn;
      totalOut += gRes.usage.tokensOut;
      totalCost += gRes.usage.estimatedCostUsd;
      const gReply = String(gRes.parsed.reply || '');
      this.store.addMessage({
        projectId,
        runId,
        channel: 'team',
        sender: 'georgina',
        recipient: 'team',
        content: gReply,
      });
      this._persistMemories('georgina', projectId, gRes.parsed.memories);
      this._persistApprovals('georgina', projectId, gRes.parsed.approvals);

      this.store.updateRun(runId, {
        status: 'done',
        tokensIn: totalIn,
        tokensOut: totalOut,
        estimatedCostUsd: totalCost,
        summary: 'Team discussion completed',
        completedAt: new Date().toISOString(),
      });
      this.store.setAgentStatus('widaa', 'online', '');
      this.store.setAgentStatus('georgina', 'online', '');
      return { runId, widaa: wReply, georgina: gReply };
    } catch (err) {
      this.store.updateRun(runId, {
        status: controller.signal.aborted ? 'aborted' : 'failed',
        error: err.message,
        completedAt: new Date().toISOString(),
      });
      this.store.setAgentStatus('widaa', 'waiting', '');
      this.store.setAgentStatus('georgina', 'waiting', '');
      throw err;
    } finally {
      this.activeControllers.delete(runId);
    }
  }

  /**
   * Full Autonomous Two-Agent Website Builder (Text Prompt -> Real Multi-File Website).
   */
  startWebsiteBuild({ projectId = 'awlad-demo', prompt, allowAutoFix = true, forceOverwrite = false }) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) throw new Error('Please describe the website you want to build.');

    const runId = crypto.randomUUID();
    const controller = new AbortController();
    this.activeControllers.set(runId, controller);

    const run = this.store.addRun({
      id: runId,
      projectId,
      mode: 'build',
      initiatedBy: 'ambassador',
      prompt: cleanPrompt,
      status: 'working',
      stage: 'planning',
      tokensIn: 0,
      tokensOut: 0,
      estimatedCostUsd: 0,
      filesWritten: [],
      conflicts: [],
      findingsCount: 0,
      summary: '',
      error: '',
      logs: [`Build started for project "${projectId}"`],
      createdAt: new Date().toISOString(),
      completedAt: null,
    });

    this.auth.logAudit({
      actor: 'ambassador',
      action: 'build.started',
      target: projectId,
      details: { runId, promptPreview: cleanPrompt.slice(0, 140) },
    });

    // Execute asynchronously so HTTP returns 202 immediately while SSE streams progress
    this._executeBuildPipeline({ run, projectId, prompt: cleanPrompt, allowAutoFix, forceOverwrite, signal: controller.signal })
      .catch(() => {
        // errors recorded in run state
      })
      .finally(() => {
        this.activeControllers.delete(runId);
      });

    return run;
  }

  async _executeBuildPipeline({ run, projectId, prompt, allowAutoFix, forceOverwrite, signal }) {
    const addLog = (msg) => {
      run.logs.push(`${new Date().toLocaleTimeString('en-GB')}  ${msg}`);
      this.store.updateRun(run.id, { logs: run.logs });
    };

    const addUsage = (u) => {
      run.tokensIn += u.tokensIn || 0;
      run.tokensOut += u.tokensOut || 0;
      run.estimatedCostUsd = Number((run.estimatedCostUsd + (u.estimatedCostUsd || 0)).toFixed(6));
      this.store.updateRun(run.id, {
        tokensIn: run.tokensIn,
        tokensOut: run.tokensOut,
        estimatedCostUsd: run.estimatedCostUsd,
      });
    };

    const t1 = this.store.upsertTask({ projectId, agentId: 'widaa', title: 'Architecture, Security & DB Plan', status: 'working' });
    const t2 = this.store.upsertTask({ projectId, agentId: 'georgina', title: 'UI/UX Design & Full-Stack Build', status: 'queued' });
    const t3 = this.store.upsertTask({ projectId, agentId: 'widaa', title: 'Security Audit & Executive Report', status: 'queued' });

    const allWritten = new Set();
    const allConflicts = [];

    try {
      const existingFiles = this.workspace.listFiles(projectId).map((f) => f.path);

      // PHASE 1: WIDAA — Architecture, Security Requirements & Database Schema
      this.store.updateRun(run.id, { stage: 'widaa_plan' });
      addLog('Phase 1: WIDAA analyzing requirements, architecture, security, and DB schema...');
      const wPlanSys = this._buildSystemPrompt('widaa', JSON_FILE_CONTRACT, prompt, projectId);
      const wPlanPrompt = `The Ambassador requested this website/app for project "${projectId}":
"""
${prompt}
"""

Existing workspace files: ${existingFiles.length ? existingFiles.join(', ') : '(empty)'}

Your Phase 1 deliverables (put inside \`files\`):
1. \`plan/architecture.md\` — complete technical blueprint, sections/pages, interactive features, responsive RTL/LTR strategy, assumptions, and clear acceptance criteria for Georgina.
2. \`database/schema.sql\` — normalized PostgreSQL/Supabase schema with RLS policies (or a clear SQL comment explaining if the requested site is purely client-side).
3. In \`handoffToPartner\`, give Georgina exact build instructions (files to produce: \`index.html\`, \`styles.css\`, \`app.js\`, \`design/design-system.md\`, plus security constraints).`;

      const planRes = await this._invokeAgentJSON({
        runId: run.id,
        agentId: 'widaa',
        stage: 'Phase 1: Architecture, Security & DB',
        system: wPlanSys,
        userPrompt: wPlanPrompt,
        signal,
      });
      addUsage(planRes.usage);

      const planWrite = this.workspace.writeAgentFiles(projectId, 'widaa', planRes.parsed.files, { force: forceOverwrite });
      planWrite.written.forEach((f) => allWritten.add(f));
      allConflicts.push(...planWrite.conflicts);
      this._persistMemories('widaa', projectId, planRes.parsed.memories);
      this._persistApprovals('widaa', projectId, planRes.parsed.approvals);

      const handoff = planRes.parsed.handoffToPartner || planRes.parsed.summary || '';
      this.store.addMessage({
        projectId,
        runId: run.id,
        channel: 'internal',
        sender: 'widaa',
        recipient: 'georgina',
        messageType: 'handoff',
        content: handoff,
      });
      this.store.upsertTask({ id: t1.id, status: 'done', notes: `Wrote ${planWrite.written.length} spec file(s)` });
      addLog(`WIDAA wrote ${planWrite.written.length} planning file(s).`);

      // PHASE 2: GEORGINA — Full UI/UX Design & Complete Runnable Website
      this.store.upsertTask({ id: t2.id, status: 'working' });
      this.store.updateRun(run.id, { stage: 'georgina_build' });
      addLog('Phase 2: GEORGINA designing UI/UX & implementing complete website...');

      const gSys = this._buildSystemPrompt('georgina', JSON_FILE_CONTRACT, prompt, projectId);
      const specText = (planRes.parsed.files || [])
        .map((f) => `--- ${f.path} ---\n${String(f.content || '').slice(0, 6000)}`)
        .join('\n\n');

      const gBuildPrompt = `Build a genuinely impressive, complete, production-quality website for project "${projectId}".

Ambassador's original prompt:
"""
${prompt}
"""

WIDAA's handoff instructions:
${handoff}

WIDAA's spec files:
${specText}

Deliver ALL runnable files inside \`files\`:
- \`design/design-system.md\` (color palette, typography, spacing, UX decisions)
- \`index.html\` (semantic HTML5, proper \`dir="rtl"\` if Arabic or \`dir="ltr"\` if English, SEO meta, SVG brand icons)
- \`styles.css\` (bespoke cohesive styling, CSS variables, animations, responsive mobile/tablet/desktop)
- \`app.js\` (strict mode, zero dead buttons, real interactivity, safe DOM handling, localStorage persistence where helpful)

Remember: ZERO placeholders, ZERO "...", ZERO broken external image URLs, ZERO eval()/document.write()/unsafe innerHTML.`;

      const buildRes = await this._invokeAgentJSON({
        runId: run.id,
        agentId: 'georgina',
        stage: 'Phase 2: UI/UX & Website Implementation',
        system: gSys,
        userPrompt: gBuildPrompt,
        signal,
      });
      addUsage(buildRes.usage);

      const buildWrite = this.workspace.writeAgentFiles(projectId, 'georgina', buildRes.parsed.files, { force: forceOverwrite });
      buildWrite.written.forEach((f) => allWritten.add(f));
      allConflicts.push(...buildWrite.conflicts);
      this._persistMemories('georgina', projectId, buildRes.parsed.memories);
      this._persistApprovals('georgina', projectId, buildRes.parsed.approvals);

      this.store.addMessage({
        projectId,
        runId: run.id,
        channel: 'internal',
        sender: 'georgina',
        recipient: 'widaa',
        messageType: 'handoff',
        content: buildRes.parsed.summary || `Implemented ${buildWrite.written.join(', ')}`,
      });
      this.store.upsertTask({ id: t2.id, status: 'done', notes: `Wrote ${buildWrite.written.length} website file(s)` });
      addLog(`GEORGINA wrote ${buildWrite.written.length} file(s): ${buildWrite.written.join(', ')}`);

      // PHASE 3: Deterministic Static Security Scan
      this.store.updateRun(run.id, { stage: 'security_scan' });
      addLog('Phase 3: Running deterministic static security scanner...');
      const currentFiles = this.workspace.readAllTextFiles(projectId);
      const findings = scanFiles(projectId, currentFiles);
      this.store.setFindingsForProject(projectId, findings);
      addLog(`Static scan complete: ${findings.length} finding(s).`);

      // PHASE 4: WIDAA — Security Audit & Quality Review
      this.store.upsertTask({ id: t3.id, status: 'working' });
      this.store.updateRun(run.id, { stage: 'widaa_review' });
      addLog('Phase 4: WIDAA auditing code quality, UX contract & security...');

      const fileSnippets = currentFiles
        .filter((f) => /\.(html|css|js)$/i.test(f.path))
        .map((f) => `--- ${f.path} ---\n${f.content.slice(0, 7000)}`)
        .join('\n\n');

      const findingsSummary = findings.length
        ? findings.map((x) => `[${x.severity.toUpperCase()}] ${x.ruleId} ${x.filePath}:${x.lineNumber} - ${x.title}`).join('\n')
        : 'No static scanner warnings.';

      const reviewRes = await this._invokeAgentJSON({
        runId: run.id,
        agentId: 'widaa',
        stage: 'Phase 4: Security Audit & Executive Report',
        system: this._buildSystemPrompt('widaa', JSON_FILE_CONTRACT, prompt, projectId),
        userPrompt: `Review the generated website for project "${projectId}".
Static scanner findings:
${findingsSummary}

Generated code:
${fileSnippets}

Deliver:
1. \`security/audit.md\` — concrete security & quality findings with severity levels and exact fixes.
2. \`reports/executive-report.md\` — concise report for the Ambassador listing real files created, key features, security status, assumptions, and honest limitations.
If critical/high security issues or broken requirements exist, describe exact fixes inside \`handoffToPartner\`. Otherwise leave \`handoffToPartner\` empty.`,
        signal,
      });
      addUsage(reviewRes.usage);

      const revWrite = this.workspace.writeAgentFiles(projectId, 'widaa', reviewRes.parsed.files, { force: forceOverwrite });
      revWrite.written.forEach((f) => allWritten.add(f));
      allConflicts.push(...revWrite.conflicts);
      this._persistMemories('widaa', projectId, reviewRes.parsed.memories);
      this._persistApprovals('widaa', projectId, reviewRes.parsed.approvals);

      // PHASE 5 (Optional): One targeted polish/fix pass if high/critical findings or concrete handoff
      const hasHighIssues = findings.some((f) => f.severity === 'critical' || f.severity === 'high');
      const fixInstructions = String(reviewRes.parsed.handoffToPartner || '').trim();
      if (allowAutoFix && (hasHighIssues || fixInstructions)) {
        this.store.updateRun(run.id, { stage: 'georgina_fix' });
        addLog('Phase 5: GEORGINA applying targeted security & quality fixes...');
        const fixRes = await this._invokeAgentJSON({
          runId: run.id,
          agentId: 'georgina',
          stage: 'Phase 5: Targeted Polish & Fixes',
          system: this._buildSystemPrompt('georgina', JSON_FILE_CONTRACT, fixInstructions || findingsSummary, projectId),
          userPrompt: `Apply ONLY the targeted fixes requested by WIDAA for project "${projectId}".
Static findings:
${findingsSummary}
WIDAA review instructions:
${fixInstructions || 'Fix all critical/high security warnings.'}

Current files:
${fileSnippets}

Return full updated content for modified files only.`,
          signal,
        });
        addUsage(fixRes.usage);
        const fixWrite = this.workspace.writeAgentFiles(projectId, 'georgina', fixRes.parsed.files, { force: forceOverwrite });
        fixWrite.written.forEach((f) => allWritten.add(f));
        allConflicts.push(...fixWrite.conflicts);
        addLog(`GEORGINA updated ${fixWrite.written.length} file(s) during fix pass.`);

        // Re-scan after fixes
        const rescanned = scanFiles(projectId, this.workspace.readAllTextFiles(projectId));
        this.store.setFindingsForProject(projectId, rescanned);
      }

      this.store.upsertTask({ id: t3.id, status: 'done', notes: 'Audit & report completed' });
      const finalFindings = this.store.state.findings.filter((f) => f.projectId === projectId);
      const summary = reviewRes.parsed.summary || `Built ${allWritten.size} files for "${projectId}".`;

      this.store.addMessage({
        projectId,
        runId: run.id,
        channel: 'team',
        sender: 'widaa',
        recipient: 'ambassador',
        messageType: 'completed_task',
        content: summary,
      });

      this.store.addInboxItem({
        projectId,
        agentId: 'widaa',
        itemType: 'completed_task',
        priority: 'normal',
        title: `Website Build Ready: ${projectId}`,
        body: `${summary}\nFiles written: ${[...allWritten].join(', ')}\nStatic findings: ${finalFindings.length}`,
      });

      this.store.updateRun(run.id, {
        status: 'done',
        stage: 'completed',
        filesWritten: [...allWritten],
        conflicts: allConflicts,
        findingsCount: finalFindings.length,
        summary,
        completedAt: new Date().toISOString(),
      });

      this.auth.logAudit({
        actor: 'system',
        action: 'build.completed',
        target: projectId,
        details: { runId: run.id, files: [...allWritten], findingsCount: finalFindings.length, conflicts: allConflicts.length },
      });

      this.store.setAgentStatus('widaa', 'online', '');
      this.store.setAgentStatus('georgina', 'online', '');
      addLog('Build pipeline finished successfully.');
    } catch (err) {
      const status = signal.aborted ? 'aborted' : 'failed';
      addLog(`${status.toUpperCase()}: ${err.message}`);
      this.store.updateRun(run.id, {
        status,
        stage: status,
        filesWritten: [...allWritten],
        conflicts: allConflicts,
        error: err.message,
        completedAt: new Date().toISOString(),
      });
      this.store.setAgentStatus('widaa', 'waiting', '');
      this.store.setAgentStatus('georgina', 'waiting', '');
      throw err;
    }
  }
}

module.exports = { OrchestratorService };
