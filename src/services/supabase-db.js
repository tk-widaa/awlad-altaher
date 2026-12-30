'use strict';

/**
 * Zero-dependency Supabase PostgREST persistence adapter.
 * Uses Node's built-in fetch against /rest/v1/ with the server-side
 * SUPABASE_SERVICE_ROLE_KEY (supports both legacy JWT `eyJ...` and new `sb_secret_...` keys).
 *
 * Strictly inactive when credentials are missing or AWLAD_DISABLE_SUPABASE=1.
 * Never exposes keys to the browser and never stores raw AI provider API keys in DB.
 */

function isLegacyJwt(key) {
  return typeof key === 'string' && key.startsWith('eyJ') && key.split('.').length === 3;
}

class SupabaseDB {
  constructor() {
    this.pending = new Set();
    this.hydratedAt = null;
    this.lastError = null;
  }

  get url() {
    return String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  }

  get key() {
    return String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  }

  isEnabled() {
    if (process.env.AWLAD_DISABLE_SUPABASE === '1') return false;
    return Boolean(this.url && this.key);
  }

  _headers(extra = {}) {
    const h = {
      apikey: this.key,
      'content-type': 'application/json',
      ...extra,
    };
    if (isLegacyJwt(this.key)) {
      h.authorization = `Bearer ${this.key}`;
    }
    return h;
  }

  async _request(pathAndQuery, opts = {}) {
    if (!this.isEnabled()) return null;
    const res = await fetch(`${this.url}/rest/v1/${pathAndQuery}`, {
      ...opts,
      headers: this._headers(opts.headers || {}),
      signal: AbortSignal.timeout(opts.timeoutMs || 12000),
    });
    if (!res.ok) {
      const txt = (await res.text()).slice(0, 260);
      const err = new Error(`Supabase ${res.status} on ${pathAndQuery}: ${txt}`);
      this.lastError = err.message;
      throw err;
    }
    this.lastError = null;
    const contentType = res.headers.get('content-type') || '';
    if (res.status === 204 || !contentType.includes('application/json')) return null;
    return res.json();
  }

  _track(promise) {
    if (!this.isEnabled()) return;
    const p = Promise.resolve(promise)
      .catch((err) => {
        this.lastError = err.message;
        console.error('[supabase-db]', err.message);
      })
      .finally(() => {
        this.pending.delete(p);
      });
    this.pending.add(p);
  }

  async flushPending() {
    if (!this.pending.size) return;
    await Promise.allSettled([...this.pending]);
  }

  async ping() {
    if (!this.isEnabled()) return { ok: false, reason: 'not_configured' };
    await this._request('app_state_blobs?select=key&limit=1');
    return { ok: true, url: this.url };
  }

  // ---------- Key-Value State Blobs ----------
  async getAllBlobs() {
    const rows = await this._request('app_state_blobs?select=key,value,updated_at');
    const map = {};
    for (const r of rows || []) {
      map[r.key] = r.value;
    }
    return map;
  }

  async getBlob(key) {
    const rows = await this._request(
      `app_state_blobs?select=value&key=eq.${encodeURIComponent(key)}&limit=1`
    );
    return rows && rows.length ? rows[0].value : null;
  }

  setBlob(key, value) {
    if (!this.isEnabled()) return;
    this._track(
      this._request('app_state_blobs', {
        method: 'POST',
        headers: { prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          key,
          value,
          updated_at: new Date().toISOString(),
        }),
      })
    );
  }

  async deleteBlob(key) {
    return this._request(`app_state_blobs?key=eq.${encodeURIComponent(key)}`, {
      method: 'DELETE',
    });
  }

  // ---------- Project File Blobs ----------
  async getAllProjectFiles() {
    return (await this._request('project_file_blobs?select=project_id,path,content,last_edited_by,manual_lock,version,updated_at')) || [];
  }

  upsertProjectFile({ projectId, path, content, lastEditedBy = 'system', manualLock = false, version = 1 }) {
    if (!this.isEnabled()) return;
    this._track(
      this._request('project_file_blobs', {
        method: 'POST',
        headers: { prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          project_id: projectId,
          path,
          content: String(content ?? ''),
          last_edited_by: ['ambassador', 'widaa', 'georgina', 'system'].includes(lastEditedBy)
            ? lastEditedBy
            : 'system',
          manual_lock: Boolean(manualLock),
          version: Math.max(1, Number(version) || 1),
          updated_at: new Date().toISOString(),
        }),
      })
    );
  }

  deleteProjectFile(projectId, relPath) {
    if (!this.isEnabled()) return;
    this._track(
      this._request(
        `project_file_blobs?project_id=eq.${encodeURIComponent(projectId)}&path=eq.${encodeURIComponent(relPath)}`,
        { method: 'DELETE' }
      )
    );
  }

  getStatus() {
    return {
      provider: this.isEnabled() ? 'supabase' : 'local',
      connected: this.isEnabled() && !this.lastError,
      configured: this.isEnabled(),
      hydratedAt: this.hydratedAt,
      lastError: this.lastError,
    };
  }
}

module.exports = { SupabaseDB, isLegacyJwt };
