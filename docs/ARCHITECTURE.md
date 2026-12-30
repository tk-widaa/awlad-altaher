# AWLAD ALTAHER — System Architecture & Implementation Roadmap

## 1. Architecture Overview

Awlad Altaher operates as a real, modular multi-agent software engineering platform with **two fully consolidated AI agents** (**WIDAA** and **GEORGINA**) supervised by the human owner (**The Ambassador**).

```text
+-------------------------------------------------------------------+
|                   Ambassador Browser Workspace                    |
|  Dashboard | Chat (1:1 / Team) | Monaco IDE | Live Preview |      |
|  Proactive Inbox | Approvals | Memories | Audit | Settings        |
|                   Arabic (RTL) <-> English (LTR)                  |
+---------------------------------+---------------------------------+
                                  | HTTP REST + SSE Streaming
+---------------------------------v---------------------------------+
|                    Node.js Server (server.js)                     |
|  - Strict static path containment & security headers              |
|  - Real-time SSE event bus (tokens, files, logs, agent messages)  |
|  - Server-side authorization gate before every sensitive action   |
+--------+--------------------+--------------------+----------------+
         |                    |                    |
+--------v--------+  +--------v--------+  +--------v----------------+
|  Orchestrator   |  |  Authorization  |  |   Proactive Scheduler   |
|  (2-Agent Flow) |  |  & Audit Engine |  |   (Budget-Guarded)      |
+--------+--------+  +--------+--------+  +--------+----------------+
         |                    |                    |
+--------v--------------------v--------------------v----------------+
|  Services: AI Provider (multi-LLM) | Memory | Static Sec Scanner  |
|  Project Workspace (dirty-edit protection) | Integrations         |
+--------+--------------------+--------------------+----------------+
         |                    |                    |
+--------v--------+  +--------v--------+  +--------v----------------+
|  Local Store    |  |  Project Files  |  |  External APIs          |
|  data/*.json(l) |  |  projects/<id>/ |  |  Anthropic/OpenAI/      |
|  (Supabase SQL  |  |  Sandboxed      |  |  Gemini/OpenRouter/     |
|   ready!)       |  |  workspace      |  |  GitHub/Supabase/Vercel |
+-----------------+  +-----------------+  +-------------------------+
```

## 2. Folder Structure

```text
e:\awlad altaher\
├── server.js                          # HTTP server, REST API, SSE streams, static serving
├── package.json                       # Zero-bloat Node >=20 package
├── .env.example                       # Documented environment variables
├── .gitignore                         # Protects .env, data/, projects/, node_modules/
├── README.md                          # Setup & usage instructions
├── docs/
│   ├── ARCHITECTURE.md                # This document (architecture, folders, roadmap)
│   ├── AGENTS_AND_ORCHESTRATION.md    # Two-agent personas, prompts & orchestration design
│   └── PERMISSIONS_AND_SECURITY.md    # Central authorization engine, scopes & audit design
├── supabase/
│   └── migrations/
│       └── 001_initial_schema.sql     # Production PostgreSQL + pgvector + RLS schema
├── src/
│   ├── utils/
│   │   ├── env.js                     # Minimal .env loader (no external deps)
│   │   ├── fs-safe.js                 # Atomic JSON/JSONL persistence & path traversal guard
│   │   └── json-extract.js            # Resilient structured JSON extraction from LLM outputs
│   ├── agents/
│   │   ├── index.js                   # Agent registry & shared output contract
│   │   ├── widaa.js                   # WIDAA: CEO + Architect + Security + Database Engineer
│   │   └── georgina.js                # GEORGINA: Senior UI/UX + Full-Stack Web Engineer
│   └── services/
│       ├── ai-provider.js             # Multi-provider real LLM adapter (streaming + abort)
│       ├── store.js                   # Central persisted state (projects, runs, chats, inbox, usage)
│       ├── memory.js                  # Separate persistent agent memory + relevance retrieval
│       ├── authorization.js           # Permission scopes, approval workflow & immutable audit log
│       ├── security-scanner.js        # Deterministic static security scanner (zero AI cost)
│       ├── workspace.js               # Project file CRUD, dirty-edit guard, diff & snapshots
│       ├── orchestrator.js            # 2-agent website build pipeline, 1:1 chat & group chat
│       ├── proactive.js               # Budget-guarded proactive initiative engine
│       └── integrations.js            # Honest GitHub / Supabase / Vercel status & connectors
├── public/
│   ├── index.html                     # App shell (Monaco CDN + responsive layout)
│   ├── styles.css                     # Dark-first design system (RTL/LTR aware)
│   ├── i18n.js                        # Full Arabic & English localization dictionary
│   └── app.js                         # Complete SPA (IDE, preview, chats, approvals, settings)
├── tests/
│   └── core.test.js                   # Unit tests (security scanner, auth, memory, fs-safe, JSON)
├── data/                              # Runtime persisted JSON/JSONL (gitignored)
└── projects/                          # Generated website workspaces (gitignored)
```

## 3. Extensibility for Future Phases

This phase intentionally excludes virtual homes, emotional simulation, city simulation, and artificial life. However, the following extension points keep future expansion non-destructive:
- Agent registry (`src/agents/index.js`) supports additional metadata modules (`worldState`, `schedule`, `relationships`).
- Event bus & audit stream (`src/services/store.js`) uses typed domain events that future simulation listeners can subscribe to.
- Supabase schema (`supabase/migrations/001_initial_schema.sql`) uses clean foreign keys and JSONB metadata fields.

## 4. Implementation Roadmap

| Phase | Scope | Status |
|-------|-------|--------|
| **Phase 1** | Foundation, clean scaffold, dark-first bilingual design system, dashboard, architecture docs & SQL migrations | Implemented |
| **Phase 2** | Two consolidated agents (WIDAA & GEORGINA), deep website-building prompts, multi-provider real AI, 1:1 chats & persistent memory | Implemented |
| **Phase 3** | Autonomous two-agent orchestration pipeline, agent-to-agent handoffs, group discussions & task tracking | Implemented |
| **Phase 4** | Proactive inbox (budget-guarded scheduler + deterministic event triggers), central authorization engine, permission scopes & immutable audit log | Implemented |
| **Phase 5** | Monaco Editor IDE, file explorer, folders/tabs, streaming code, diff viewer, manual-edit protection & live responsive preview | Implemented |
| **Phase 6** | End-to-end text-to-website collaborative pipeline with automated static security scan & refinement pass | Implemented |
| **Phase 7** | Real GitHub OAuth/API, Supabase live SQL/schema execution & Vercel deployment flows (server-side, approval-gated) | Status & approval hooks ready; full OAuth flows pending user credentials |
| **Phase 8** | Sandboxed container execution (Docker/Firecracker), full Supabase Auth/Realtime migration, pgvector embeddings & production observability | Planned |
