# Two-Agent Architecture & Orchestration Design

## 1. Consolidated Agent Roster (2 Agents Only)

To eliminate fragmentation and maximize execution quality, all six original disciplines are unified into two independent, deeply trained AI engineers:

### 01 — WIDAA (`وداعه`)
- **Consolidated Roles:**
  1. **CEO & General Manager** (strategy, delegation, coordination, quality review, executive reporting, Ambassador communication).
  2. **Software Architect & Project Planner** (requirements analysis, system architecture, tech selection, roadmaps, complexity & dependency analysis).
  3. **Cybersecurity Engineer** (OWASP Top 10, XSS/CSRF/SQLi defense, auth/authz, secrets hygiene, CSP/headers, RLS auditing).
  4. **Database Engineer** (PostgreSQL, SQL, Supabase schema design, migrations, relationships, indexing, RLS policies, backup/recovery).
- **Personality:** Confident, strategic, methodical, cautious, security-oriented, organized, precise.
- **Owns Files:** `plan/`, `database/`, `security/`, `reports/`.

### 02 — GEORGINA (`جورجينا`)
- **Consolidated Roles:**
  1. **Senior UI/UX Designer** (visual identity, design systems, typography, color harmony, dark/light aesthetics, RTL/LTR layout mastery, micro-interactions, WCAG AA accessibility).
  2. **Full-Stack Web Engineer** (HTML5, CSS3, JS, TypeScript, React, Next.js, Node.js APIs, Python, PHP, responsive layout engineering, debugging, deployment readiness).
- **Personality:** Creative, expressive, confident, detail-oriented, practical, hardworking, technically sharp.
- **Owns Files:** `design/`, web root (`index.html`, `styles.css`, `app.js`, components, API files, etc.).

## 2. Real Website-Building Workflow (Text Input -> Complete Website)

When the Ambassador submits a website prompt in **Build Website** mode:

```text
[Ambassador Text Prompt]
          │
          ▼
[Phase 1: WIDAA — Plan, Architecture, DB Schema & Security Baseline]
  • Analyzes prompt, lists explicit assumptions
  • Writes plan/architecture.md & database/schema.sql (if data needed)
  • Defines security rules & explicit acceptance criteria for Georgina
  • Sends structured handoff message to Georgina
          │
          ▼
[Phase 2: GEORGINA — UI/UX Design & Full-Stack Implementation]
  • Reads Ambassador prompt + Widaa's spec + her own relevant memories
  • Writes design/design-system.md
  • Streams complete runnable website files (HTML, CSS, JS / multi-file)
  • Never writes placeholders ("...", lorem ipsum) or dead buttons
  • Respects manual-edit protection (flags dirty files instead of overwriting)
          │
          ▼
[Phase 3: Deterministic Static Security Scan] (0 AI tokens)
  • Scans every generated file for hardcoded secrets, unsafe innerHTML/eval,
    SQL concatenation, path traversal, insecure http:// links, missing meta
          │
          ▼
[Phase 4: WIDAA — Code, UX Contract & Security Review]
  • Inspects actual generated files + static scanner findings
  • Writes security/audit.md with severity ratings (high/medium/low)
  • Issues verdict: approved | needs_fixes
          │
          ├── If needs_fixes (max 1 auto-refinement pass):
          ▼
[Phase 5: GEORGINA — Fix & Polish]
  • Addresses concrete issues flagged by Widaa
  • Updates only affected files (honoring manual edits)
          │
          ▼
[Phase 6: WIDAA — Final Executive Report]
  • Writes reports/executive-report.md summarizing actual files created,
    security checks, assumptions, and approval proposals if external actions needed
  • Records durable memories for both agents
  • Logs everything in the immutable audit log
```

## 3. Memory Isolation & Retrieval
- Each agent has an independent memory bucket (`widaa` vs `georgina`).
- Memory types: `task`, `decision`, `preference`, `discovery`, `mistake`, `question`, `commitment`, `interaction`.
- Only the top-N relevant memories (scored by token overlap, importance, and recency) are injected into a given prompt.
- The Ambassador can inspect, search, add, and delete any memory.

## 4. Provider Independence
- Each agent can be independently configured with:
  - `anthropic` (Claude Messages API)
  - `openai` (Chat Completions API)
  - `gemini` (Google Gemini generateContent / streamGenerateContent)
  - `openrouter` (OpenAI-compatible)
  - `custom` (Ollama or any OpenAI-compatible server)
- If no provider key is configured, runs return a clear configuration error rather than fabricated responses.
