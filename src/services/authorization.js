'use strict';

const path = require('path');
const crypto = require('crypto');
const { readJson, writeJsonAtomic, appendJsonLine, readJsonLines } = require('../utils/fs-safe');
const { DATA_DIR } = require('./store');

const AUTH_FILE = path.join(DATA_DIR, 'authorization.json');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.jsonl');

const VALID_SCOPES = new Set([
  'read_only',
  'dev_access',
  'project_access',
  'db_read',
  'db_write',
  'deploy_access',
  'github_access',
  'temporary_access',
  'one_time',
]);

class AuthorizationService {
  constructor(store) {
    this.store = store;
    this.db = null;
    const saved = readJson(AUTH_FILE, {});
    this.approvals = Array.isArray(saved.approvals) ? saved.approvals : [];
    this.grants = Array.isArray(saved.grants) ? saved.grants : [];
    const existingAudit = readJsonLines(AUDIT_FILE, 0);
    this.auditEntries = existingAudit;
    this.lastSeq = existingAudit.length ? existingAudit[existingAudit.length - 1].seq : 0;
    this.lastHash = existingAudit.length ? existingAudit[existingAudit.length - 1].hash : 'GENESIS';
  }

  setDb(db) {
    this.db = db;
  }

  applyRemote(remoteAuth, remoteAudit) {
    if (remoteAuth && typeof remoteAuth === 'object') {
      this.approvals = Array.isArray(remoteAuth.approvals) ? remoteAuth.approvals : [];
      this.grants = Array.isArray(remoteAuth.grants) ? remoteAuth.grants : [];
      writeJsonAtomic(AUTH_FILE, { approvals: this.approvals, grants: this.grants });
    }
    if (Array.isArray(remoteAudit) && remoteAudit.length) {
      this.auditEntries = remoteAudit;
      const last = remoteAudit[remoteAudit.length - 1];
      this.lastSeq = last.seq || remoteAudit.length;
      this.lastHash = last.hash || 'GENESIS';
    }
  }

  _save() {
    writeJsonAtomic(AUTH_FILE, {
      approvals: this.approvals,
      grants: this.grants,
    });
    if (this.db) {
      this.db.setBlob('authorization', { approvals: this.approvals, grants: this.grants });
    }
  }

  logAudit({ actor, action, target, details = {} }) {
    this.lastSeq += 1;
    const entry = {
      seq: this.lastSeq,
      timestamp: new Date().toISOString(),
      actor: String(actor || 'system'),
      action: String(action || 'event'),
      target: String(target || ''),
      details,
      prevHash: this.lastHash,
    };
    entry.hash = crypto
      .createHash('sha256')
      .update(JSON.stringify(entry))
      .digest('hex');
    this.lastHash = entry.hash;
    this.auditEntries.push(entry);
    if (this.auditEntries.length > 500) this.auditEntries = this.auditEntries.slice(-500);
    appendJsonLine(AUDIT_FILE, entry);
    if (this.db) this.db.setBlob('audit', this.auditEntries.slice(-400));
    this.store.emitEvent('audit', entry);
    return entry;
  }

  getAuditLog(limit = 150) {
    const src = this.auditEntries.length ? this.auditEntries : readJsonLines(AUDIT_FILE, limit);
    return src.slice(-limit).reverse();
  }

  verifyAuditChain() {
    const entries = this.auditEntries.length ? this.auditEntries : readJsonLines(AUDIT_FILE, 0);
    if (!entries.length) return { valid: true, count: 0 };
    // Support truncated windows gracefully by checking linkage from first retained entry
    let prev = entries[0].prevHash;
    for (const entry of entries) {
      if (entry.prevHash !== prev) {
        return { valid: false, brokenAtSeq: entry.seq };
      }
      const { hash, ...rest } = entry;
      const expected = crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
      if (hash !== expected) {
        return { valid: false, brokenAtSeq: entry.seq };
      }
      prev = hash;
    }
    return { valid: true, count: entries.length };
  }

  listApprovals() {
    return this.approvals;
  }

  listGrants() {
    return this.grants;
  }

  createApprovalRequest({
    projectId = null,
    requestingAgent,
    actionName,
    reason,
    targetSystem = 'external',
    description = '',
    expectedResult = '',
    risks = '',
    requiredPermissions = [],
    reversible = true,
    estimatedCostUsd = 0,
  }) {
    const req = {
      id: crypto.randomUUID(),
      projectId,
      requestingAgent,
      actionName: String(actionName || 'External Action'),
      reason: String(reason || ''),
      targetSystem: String(targetSystem || 'external'),
      description: String(description || ''),
      expectedResult: String(expectedResult || ''),
      risks: String(risks || ''),
      requiredPermissions: Array.isArray(requiredPermissions)
        ? requiredPermissions.filter((p) => VALID_SCOPES.has(p))
        : [],
      reversible: Boolean(reversible),
      estimatedCostUsd: Number(estimatedCostUsd) || 0,
      status: 'pending',
      ambassadorNote: '',
      grantedScope: null,
      createdAt: new Date().toISOString(),
      decidedAt: null,
    };
    this.approvals.unshift(req);
    this._save();

    this.store.addInboxItem({
      projectId,
      agentId: requestingAgent,
      itemType: 'approval_request',
      priority: 'high',
      title: `Approval Required: ${req.actionName}`,
      body: `${req.reason}\nTarget: ${req.targetSystem}\nRisks: ${req.risks || 'Not specified'}`,
    });

    this.logAudit({
      actor: requestingAgent,
      action: 'approval.requested',
      target: req.targetSystem,
      details: { approvalId: req.id, actionName: req.actionName, requiredPermissions: req.requiredPermissions },
    });

    this.store.emitEvent('approval', req);
    return req;
  }

  decideApproval(id, { decision, note = '', scope = null, expiresInHours = null, modifications = null }) {
    const req = this.approvals.find((a) => a.id === id);
    if (!req) throw new Error('Approval request not found');

    const allowed = new Set(['approved', 'rejected', 'clarification_requested', 'modified', 'revoked']);
    if (!allowed.has(decision)) throw new Error('Invalid decision');

    if (modifications && typeof modifications === 'object') {
      if (typeof modifications.description === 'string') req.description = modifications.description;
      if (typeof modifications.targetSystem === 'string') req.targetSystem = modifications.targetSystem;
    }

    req.status = decision;
    req.ambassadorNote = String(note || '');
    req.decidedAt = new Date().toISOString();

    if (decision === 'approved' || decision === 'modified') {
      const scopes = scope && VALID_SCOPES.has(scope)
        ? [scope]
        : req.requiredPermissions.length
          ? req.requiredPermissions
          : ['one_time'];
      req.grantedScope = scopes.join(', ');
      const expiresAt = expiresInHours
        ? new Date(Date.now() + Number(expiresInHours) * 3600 * 1000).toISOString()
        : null;

      for (const s of scopes) {
        this.grants.unshift({
          id: crypto.randomUUID(),
          agentId: req.requestingAgent,
          projectId: req.projectId,
          scope: s,
          target: req.targetSystem,
          approvalId: req.id,
          oneTimeConsumed: false,
          expiresAt,
          revokedAt: null,
          createdAt: new Date().toISOString(),
        });
      }
    }

    if (decision === 'revoked') {
      for (const g of this.grants) {
        if (g.approvalId === req.id && !g.revokedAt) {
          g.revokedAt = new Date().toISOString();
        }
      }
    }

    this._save();
    this.logAudit({
      actor: 'ambassador',
      action: `approval.${decision}`,
      target: req.targetSystem,
      details: { approvalId: req.id, actionName: req.actionName, scope: req.grantedScope, note: req.ambassadorNote },
    });
    this.store.emitEvent('approval', req);
    return req;
  }

  revokeGrant(grantId) {
    const grant = this.grants.find((g) => g.id === grantId);
    if (!grant) throw new Error('Grant not found');
    grant.revokedAt = new Date().toISOString();
    this._save();
    this.logAudit({
      actor: 'ambassador',
      action: 'permission.revoked',
      target: grant.target,
      details: { grantId, agentId: grant.agentId, scope: grant.scope },
    });
    this.store.emitEvent('grant', grant);
    return grant;
  }

  /**
   * Server-side permission enforcement immediately before any consequential action.
   */
  assertPermitted({ agentId, scope, projectId = null, target = '*' }) {
    if (scope === 'read_only' || scope === 'dev_access') {
      return { allowed: true, implicit: true };
    }
    const now = Date.now();
    const grant = this.grants.find((g) => {
      if (g.revokedAt) return false;
      if (g.agentId !== agentId) return false;
      if (g.scope !== scope && g.scope !== 'one_time') return false;
      if (g.scope === 'one_time' && g.oneTimeConsumed) return false;
      if (g.projectId && projectId && g.projectId !== projectId) return false;
      if (g.target !== '*' && target !== '*' && g.target !== target) return false;
      if (g.expiresAt && new Date(g.expiresAt).getTime() < now) return false;
      return true;
    });

    if (!grant) {
      throw new Error(`Permission denied: agent "${agentId}" lacks active "${scope}" grant for "${target}".`);
    }
    if (grant.scope === 'one_time') {
      grant.oneTimeConsumed = true;
      this._save();
    }
    return { allowed: true, grantId: grant.id };
  }
}

module.exports = { AuthorizationService, VALID_SCOPES };
