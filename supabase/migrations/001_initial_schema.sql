-- ============================================================
-- AWLAD ALTAHER — Supabase / PostgreSQL Initial Migration
-- Two Consolidated Agents: WIDAA & GEORGINA
-- Includes pgvector semantic memory + RLS policies
-- ============================================================

create extension if not exists "pgcrypto";
create extension if not exists "vector";

-- 1. Agents Registry (2 consolidated agents)
create table if not exists public.agents (
  id text primary key check (id in ('widaa', 'georgina')),
  name_en text not null,
  name_ar text not null,
  title_en text not null,
  title_ar text not null,
  roles jsonb not null default '[]'::jsonb,
  provider text not null default 'anthropic',
  model text not null,
  system_prompt text not null,
  status text not null default 'offline' check (status in ('online', 'working', 'waiting', 'offline')),
  config jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- 2. Projects
create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{0,60}$'),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  description text default '',
  language text not null default 'ar' check (language in ('ar', 'en')),
  status text not null default 'active' check (status in ('active', 'archived', 'paused')),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 3. Project Files (versioned for diff & manual edit protection)
create table if not exists public.project_files (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  path text not null,
  content text not null default '',
  content_hash text not null,
  last_edited_by text not null check (last_edited_by in ('ambassador', 'widaa', 'georgina', 'system')),
  manual_lock boolean not null default false,
  version integer not null default 1,
  updated_at timestamptz not null default now(),
  unique (project_id, path)
);

-- 4. Agent Tasks & Orchestration Runs
create table if not exists public.agent_runs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete set null,
  mode text not null check (mode in ('build', 'chat', 'group', 'review', 'proactive')),
  initiated_by text not null check (initiated_by in ('ambassador', 'widaa', 'georgina', 'scheduler')),
  prompt text not null,
  status text not null default 'queued' check (status in ('queued', 'working', 'done', 'failed', 'aborted')),
  tokens_in integer not null default 0,
  tokens_out integer not null default 0,
  estimated_cost_usd numeric(12, 6) not null default 0,
  error text,
  summary text,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

-- 5. Messages (1:1 chats, group discussions, agent-to-agent handoffs)
create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  run_id uuid references public.agent_runs(id) on delete set null,
  channel text not null, -- 'widaa' | 'georgina' | 'team' | 'internal'
  sender text not null check (sender in ('ambassador', 'widaa', 'georgina', 'system')),
  recipient text not null check (recipient in ('ambassador', 'widaa', 'georgina', 'team')),
  message_type text not null default 'chat',
  content text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists idx_messages_channel_time on public.messages(channel, created_at desc);

-- 6. Proactive Inbox Items (agent-initiated communications)
create table if not exists public.inbox_items (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete set null,
  agent_id text not null references public.agents(id),
  item_type text not null check (item_type in (
    'alert', 'idea', 'recommendation', 'project_update',
    'approval_request', 'meeting_request', 'budget_request',
    'question', 'completed_task'
  )),
  priority text not null default 'normal' check (priority in ('critical', 'high', 'normal', 'low')),
  title text not null,
  body text not null,
  status text not null default 'unread' check (status in ('unread', 'read', 'replied', 'dismissed')),
  reply text,
  created_at timestamptz not null default now()
);

-- 7. Separate Persistent Agent Memory with pgvector
create table if not exists public.agent_memories (
  id uuid primary key default gen_random_uuid(),
  agent_id text not null references public.agents(id),
  project_id uuid references public.projects(id) on delete set null,
  memory_type text not null check (memory_type in (
    'task', 'decision', 'preference', 'discovery',
    'mistake', 'question', 'commitment', 'interaction'
  )),
  content text not null,
  keywords text[] not null default '{}',
  importance smallint not null default 3 check (importance between 1 and 5),
  embedding vector(1536),
  created_at timestamptz not null default now()
);
create index if not exists idx_memories_agent on public.agent_memories(agent_id, importance desc, created_at desc);

-- 8. Approval Requests (Central Authorization Engine)
create table if not exists public.approval_requests (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete set null,
  requesting_agent text not null references public.agents(id),
  action_name text not null,
  reason text not null,
  target_system text not null,
  description text not null,
  expected_result text default '',
  risks text default '',
  required_permissions text[] not null default '{}',
  reversible boolean not null default true,
  estimated_cost_usd numeric(12, 6) not null default 0,
  status text not null default 'pending' check (status in (
    'pending', 'approved', 'rejected', 'clarification_requested', 'modified', 'revoked'
  )),
  ambassador_note text,
  granted_scope text,
  expires_at timestamptz,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);

-- 9. Active Permission Grants
create table if not exists public.permission_grants (
  id uuid primary key default gen_random_uuid(),
  agent_id text not null references public.agents(id),
  project_id uuid references public.projects(id) on delete cascade,
  scope text not null check (scope in (
    'read_only', 'dev_access', 'project_access', 'db_read', 'db_write',
    'deploy_access', 'github_access', 'temporary_access', 'one_time'
  )),
  target text not null default '*',
  approval_id uuid references public.approval_requests(id) on delete set null,
  one_time_consumed boolean not null default false,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

-- 10. Security Findings (deterministic + AI audited)
create table if not exists public.security_findings (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  source text not null check (source in ('static_scanner', 'widaa')),
  severity text not null check (severity in ('critical', 'high', 'medium', 'low', 'info')),
  file_path text,
  line_number integer,
  rule_id text,
  title text not null,
  recommendation text not null,
  resolved boolean not null default false,
  created_at timestamptz not null default now()
);

-- 11. Immutable Hash-Chained Audit Log
create table if not exists public.audit_log (
  seq bigserial primary key,
  actor text not null,
  action text not null,
  target text not null,
  details jsonb not null default '{}'::jsonb,
  prev_hash text not null,
  entry_hash text not null,
  created_at timestamptz not null default now()
);

-- 12. Row-Level Security (Owner / Ambassador Isolation)
alter table public.projects enable row level security;
alter table public.project_files enable row level security;
alter table public.agent_runs enable row level security;
alter table public.messages enable row level security;
alter table public.inbox_items enable row level security;
alter table public.agent_memories enable row level security;
alter table public.approval_requests enable row level security;
alter table public.permission_grants enable row level security;
alter table public.security_findings enable row level security;
alter table public.audit_log enable row level security;

create policy "owner_manage_projects" on public.projects
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);

create policy "owner_manage_project_files" on public.project_files
  for all using (exists (
    select 1 from public.projects p where p.id = project_id and p.owner_id = auth.uid()
  ));

-- Service role executes backend orchestration; never expose service_role key to frontend.
create policy "audit_read_authenticated" on public.audit_log
  for select using (auth.role() = 'authenticated');
