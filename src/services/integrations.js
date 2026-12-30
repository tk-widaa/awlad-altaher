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
}

module.exports = { IntegrationsService };
