'use strict';

/**
 * Honest external integration inspector & server-side guarded connectors.
 * Never simulates fake successful GitHub/Supabase/Vercel operations.
 */

class IntegrationsService {
  constructor(auth) {
    this.auth = auth;
  }

  getStatus() {
    return {
      github: {
        name: 'GitHub',
        configured: Boolean(process.env.GITHUB_TOKEN),
        ownerAgent: 'widaa',
        note: process.env.GITHUB_TOKEN
          ? 'Server-side token detected (write operations remain approval-gated).'
          : 'Not connected. Set GITHUB_TOKEN in .env for live API access.',
      },
      supabase: {
        name: 'Supabase',
        configured: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY),
        ownerAgent: 'widaa',
        note: process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
          ? 'Server-side URL & service role key detected (never exposed to browser).'
          : 'Not connected. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.',
      },
      vercel: {
        name: 'Vercel',
        configured: Boolean(process.env.VERCEL_TOKEN),
        ownerAgent: 'georgina',
        note: process.env.VERCEL_TOKEN
          ? 'Server-side token detected (production deploys require approval).'
          : 'Not connected. Set VERCEL_TOKEN in .env.',
      },
    };
  }

  async verifyGithub({ agentId = 'widaa' } = {}) {
    if (!process.env.GITHUB_TOKEN) {
      throw new Error('GITHUB_TOKEN is not configured in .env.');
    }
    const res = await fetch('https://api.github.com/user', {
      headers: {
        authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'awlad-altaher-platform',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`GitHub API ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const user = await res.json();
    this.auth.logAudit({ actor: agentId, action: 'integration.github.verified', target: user.login });
    return { ok: true, login: user.login, url: user.html_url };
  }

  async verifyVercel({ agentId = 'georgina' } = {}) {
    if (!process.env.VERCEL_TOKEN) {
      throw new Error('VERCEL_TOKEN is not configured in .env.');
    }
    const res = await fetch('https://api.vercel.com/v2/user', {
      headers: { authorization: `Bearer ${process.env.VERCEL_TOKEN}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Vercel API ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const data = await res.json();
    this.auth.logAudit({ actor: agentId, action: 'integration.vercel.verified', target: data.user?.username || 'vercel' });
    return { ok: true, username: data.user?.username, email: data.user?.email };
  }

  async verifySupabase({ agentId = 'widaa' } = {}) {
    const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    if (!url || !key) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured in .env.');
    }
    const headers = { apikey: key };
    if (key.startsWith('eyJ') && key.split('.').length === 3) {
      headers.authorization = `Bearer ${key}`;
    }
    const res = await fetch(`${url}/rest/v1/`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Supabase API ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    this.auth.logAudit({ actor: agentId, action: 'integration.supabase.verified', target: url });
    return { ok: true, url };
  }

  /**
   * Deploys static/generated project files directly to Vercel via REST API v13.
   * Server-side gated: requires explicit Ambassador approval OR active deploy_access grant.
   */
  async deployProjectToVercel({
    agentId = 'ambassador',
    projectId,
    projectName,
    files,
    target = 'preview',
    ambassadorApproved = false,
  }) {
    if (!process.env.VERCEL_TOKEN) {
      throw new Error('VERCEL_TOKEN is not configured in .env.');
    }
    if (!Array.isArray(files) || !files.length) {
      throw new Error('Project has no files to deploy.');
    }

    const deployName = String(projectName || projectId || 'awlad-site')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'awlad-site';

    if (!ambassadorApproved || target === 'production') {
      if (!ambassadorApproved) {
        this.auth.assertPermitted({
          agentId,
          scope: 'deploy_access',
          projectId,
          target: deployName,
        });
      }
    }

    const vercelFiles = files
      .filter((f) => f && typeof f.path === 'string' && !f.path.includes('..'))
      .slice(0, 60)
      .map((f) => ({
        file: f.path.replace(/^\/+/, '').replace(/\\/g, '/'),
        data: String(f.content ?? ''),
        encoding: 'utf-8',
      }));

    const res = await fetch('https://api.vercel.com/v13/deployments', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${process.env.VERCEL_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: deployName,
        files: vercelFiles,
        target: target === 'production' ? 'production' : undefined,
        projectSettings: { framework: null },
      }),
      signal: AbortSignal.timeout(30000),
    });

    if (!res.ok) {
      throw new Error(`Vercel Deploy API ${res.status}: ${(await res.text()).slice(0, 260)}`);
    }

    const data = await res.json();
    const deployUrl = data.url ? `https://${data.url}` : '';
    this.auth.logAudit({
      actor: agentId,
      action: 'integration.vercel.deployed',
      target: `${deployName} (${target})`,
      details: { projectId, deploymentId: data.id, url: deployUrl, filesCount: vercelFiles.length },
    });

    return {
      ok: true,
      id: data.id,
      name: deployName,
      target,
      url: deployUrl,
      readyState: data.readyState || 'QUEUED',
    };
  }

  /**
   * Pushes generated project files to a GitHub repository via REST Contents API.
   * Server-side gated: requires explicit Ambassador trigger OR active github_access grant.
   */
  async pushProjectToGithub({
    agentId = 'ambassador',
    projectId,
    repo,
    branch = 'main',
    commitMessage,
    files,
    ambassadorApproved = false,
  }) {
    if (!process.env.GITHUB_TOKEN) {
      throw new Error('GITHUB_TOKEN is not configured in .env.');
    }
    const cleanRepo = String(repo || '').trim();
    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(cleanRepo)) {
      throw new Error('Repository must be in "owner/repo" format.');
    }
    const cleanBranch = String(branch || 'main').trim() || 'main';
    if (!Array.isArray(files) || !files.length) {
      throw new Error('Project has no files to push.');
    }

    if (!ambassadorApproved) {
      this.auth.assertPermitted({
        agentId,
        scope: 'github_access',
        projectId,
        target: cleanRepo,
      });
    }

    const headers = {
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'awlad-altaher-platform',
    };

    const uploaded = [];
    const message = String(commitMessage || `Update ${projectId} from AWLAD ALTAHER`).slice(0, 160);

    for (const f of files.slice(0, 40)) {
      const filePath = String(f.path || '').replace(/^\/+/, '').replace(/\\/g, '/');
      if (!filePath || filePath.includes('..')) continue;
      const apiUrl = `https://api.github.com/repos/${cleanRepo}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`;

      let existingSha;
      const getRes = await fetch(`${apiUrl}?ref=${encodeURIComponent(cleanBranch)}`, {
        headers,
        signal: AbortSignal.timeout(15000),
      });
      if (getRes.ok) {
        const existing = await getRes.json();
        existingSha = existing.sha;
      }

      const putRes = await fetch(apiUrl, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          message,
          branch: cleanBranch,
          content: Buffer.from(String(f.content ?? ''), 'utf8').toString('base64'),
          ...(existingSha ? { sha: existingSha } : {}),
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!putRes.ok) {
        throw new Error(`GitHub API ${putRes.status} on ${filePath}: ${(await putRes.text()).slice(0, 220)}`);
      }
      uploaded.push(filePath);
    }

    this.auth.logAudit({
      actor: agentId,
      action: 'integration.github.pushed',
      target: `${cleanRepo}@${cleanBranch}`,
      details: { projectId, filesCount: uploaded.length, files: uploaded },
    });

    return {
      ok: true,
      repo: cleanRepo,
      branch: cleanBranch,
      files: uploaded,
      url: `https://github.com/${cleanRepo}/tree/${encodeURIComponent(cleanBranch)}`,
    };
  }
}

module.exports = { IntegrationsService };
