'use strict';

(() => {
  const state = {
    lang: 'ar',
    view: 'dashboard',
    projectId: 'awlad-demo',
    data: null,
    files: [],
    openTabs: [],
    activeFile: null,
    fileContent: '',
    dirty: false,
    monacoReady: false,
    monacoEditor: null,
    chatChannel: 'team',
    memAgent: 'widaa',
    auditData: { entries: [], integrity: { valid: true, count: 0 } },
    streamText: '',
    activeBuildId: null,
    previewWidth: '100%',
  };

  const t = (k) => (window.I18N?.[state.lang]?.[k]) || k;
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const $ = (sel) => document.querySelector(sel);

  function toast(msg, kind = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${kind === 'err' ? 'err' : kind === 'ok' ? 'ok' : ''}`;
    el.textContent = msg;
    $('#toastRoot').appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      showLoginGate();
      throw new Error(json.error || 'Authentication required');
    }
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }

  function showLoginGate(errorMsg = '') {
    const gate = $('#loginGate');
    if (gate) gate.classList.remove('hidden');
    const err = $('#loginError');
    if (err) {
      if (errorMsg) {
        err.textContent = errorMsg;
        err.classList.remove('hidden');
      } else {
        err.classList.add('hidden');
      }
    }
  }

  function hideLoginGate() {
    const gate = $('#loginGate');
    if (gate) gate.classList.add('hidden');
  }

  function applyLang(lang) {
    state.lang = lang === 'en' ? 'en' : 'ar';
    document.documentElement.lang = state.lang;
    document.documentElement.dir = state.lang === 'ar' ? 'rtl' : 'ltr';
    $('#langToggle').textContent = state.lang === 'ar' ? 'EN' : 'AR';
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    renderAll();
  }

  function setView(view) {
    state.view = view;
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === view);
    });
    document.querySelectorAll('.view').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `view-${view}`);
    });
    const titleKey = `nav${view.charAt(0).toUpperCase()}${view.slice(1)}`;
    $('#pageTitle').textContent = t(titleKey);
    $('#sidebar').classList.remove('open');
    if (view === 'ide') {
      loadFiles().then(() => renderIde());
    } else if (view === 'memories') {
      loadMemoriesAndAudit();
    } else {
      renderCurrentView();
    }
  }

  async function bootstrap() {
    try {
      const auth = await api('/api/auth/status');
      const logoutBtn = $('#logoutBtn');
      if (logoutBtn) logoutBtn.classList.toggle('hidden', !auth.enabled);
      if (auth.enabled && !auth.authenticated) {
        applyLang(state.lang);
        showLoginGate();
        return;
      }
      hideLoginGate();
      const data = await api('/api/bootstrap');
      state.data = data;
      if (data.settings?.ui?.language) {
        state.lang = data.settings.ui.language;
      }
      if (data.projects?.length && !data.projects.some((p) => p.id === state.projectId)) {
        state.projectId = data.projects[0].id;
      }
      applyLang(state.lang);
      connectSSE();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function connectSSE() {
    const es = new EventSource('/api/events');
    es.onopen = () => {
      $('#sseStatus').innerHTML = `<span class="status-dot"></span><span>${esc(t('liveConnected'))}</span>`;
    };
    es.onerror = () => {
      $('#sseStatus').innerHTML = `<span class="status-dot off"></span><span>${esc(t('liveOffline'))}</span>`;
    };
    es.onmessage = (evt) => {
      try {
        const event = JSON.parse(evt.data);
        handleEvent(event);
      } catch {
        // ignore ping
      }
    };
  }

  function handleEvent({ type, payload }) {
    if (!state.data) return;
    if (type === 'stream_start') {
      state.activeBuildId = payload.runId;
      state.streamText += `\n=== [${payload.agentId.toUpperCase()}] ${payload.stage} ===\n`;
      const box = $('#streamBox');
      if (box) { box.textContent = state.streamText; box.scrollTop = box.scrollHeight; }
    } else if (type === 'stream_delta') {
      state.streamText += payload.delta;
      if (state.streamText.length > 60000) state.streamText = state.streamText.slice(-50000);
      const box = $('#streamBox');
      if (box) { box.textContent = state.streamText; box.scrollTop = box.scrollHeight; }
    } else if (type === 'agent_status') {
      const a = state.data.agents.find((x) => x.id === payload.agentId);
      if (a) a.status = { state: payload.state, activity: payload.activity, updatedAt: payload.updatedAt };
      if (state.view === 'dashboard') renderDashboard();
    } else if (type === 'run') {
      const idx = state.data.runs.findIndex((r) => r.id === payload.id);
      if (idx === -1) state.data.runs.unshift(payload);
      else state.data.runs[idx] = payload;
      if (payload.status !== 'working' && payload.id === state.activeBuildId) {
        state.activeBuildId = null;
      }
      if (state.view === 'dashboard' || state.view === 'builder') renderCurrentView();
    } else if (type === 'message') {
      state.data.messages.push(payload);
      if (state.view === 'chat') renderChat();
    } else if (type === 'inbox') {
      const idx = state.data.inbox.findIndex((i) => i.id === payload.id);
      if (idx === -1) state.data.inbox.unshift(payload);
      else state.data.inbox[idx] = payload;
      updateBadges();
      if (state.view === 'inbox') renderInbox();
    } else if (type === 'approval') {
      const idx = state.data.approvals.findIndex((a) => a.id === payload.id);
      if (idx === -1) state.data.approvals.unshift(payload);
      else state.data.approvals[idx] = payload;
      updateBadges();
      if (state.view === 'approvals' || state.view === 'dashboard') renderCurrentView();
    } else if (type === 'usage') {
      state.data.usage = payload;
      updateTopbar();
    } else if (type === 'file_changed' && payload.projectId === state.projectId) {
      loadFiles().then(() => {
        if (state.view === 'ide') {
          renderFileList();
          refreshPreview();
        }
      });
    } else if (type === 'findings') {
      state.data.findings = [
        ...state.data.findings.filter((f) => f.projectId !== payload.projectId),
        ...payload.findings,
      ];
      if (state.view === 'dashboard' || state.view === 'ide') renderCurrentView();
    } else if (type === 'settings') {
      state.data.settings = payload;
      updateTopbar();
    } else if (type === 'project') {
      if (!state.data.projects.some((p) => p.id === payload.id)) {
        state.data.projects.unshift(payload);
      }
      renderProjectSelect();
    }
  }

  function updateTopbar() {
    if (!state.data) return;
    const u = state.data.usage;
    $('#usagePill').textContent = `${(u.totalTokens || 0).toLocaleString()} / ${(u.dailyLimit || 0).toLocaleString()}`;
    const anyConfigured = Object.values(state.data.settings?.providersConfigured || {}).some(Boolean);
    const banner = $('#providerBanner');
    if (!anyConfigured) {
      banner.classList.remove('hidden');
      banner.innerHTML = `<span>${esc(t('noKeyBanner'))}</span><button class="btn btn-sm btn-primary" id="bannerSettingsBtn">${esc(t('goSettings'))}</button>`;
      $('#bannerSettingsBtn').onclick = () => setView('settings');
    } else if (state.data.serverless && !state.data.database?.connected) {
      banner.classList.remove('hidden');
      banner.innerHTML = `<span>${esc(t('serverlessBanner'))}</span><button class="btn btn-sm" id="bannerSettingsBtn">${esc(t('goSettings'))}</button>`;
      $('#bannerSettingsBtn').onclick = () => setView('settings');
    } else {
      banner.classList.add('hidden');
    }
  }

  function updateBadges() {
    if (!state.data) return;
    const unread = state.data.inbox.filter((i) => i.status === 'unread').length;
    const ib = $('#inboxBadge');
    ib.textContent = unread;
    ib.classList.toggle('hidden', unread === 0);

    const pending = state.data.approvals.filter((a) => a.status === 'pending').length;
    const ab = $('#approvalsBadge');
    ab.textContent = pending;
    ab.classList.toggle('hidden', pending === 0);
  }

  function renderProjectSelect() {
    const sel = $('#projectSelect');
    sel.innerHTML = (state.data?.projects || [])
      .map((p) => `<option value="${esc(p.id)}" ${p.id === state.projectId ? 'selected' : ''}>${esc(p.name)} (${esc(p.id)})</option>`)
      .join('');
  }

  function renderAll() {
    if (!state.data) return;
    renderProjectSelect();
    updateTopbar();
    updateBadges();
    renderCurrentView();
  }

  function renderCurrentView() {
    if (!state.data) return;
    switch (state.view) {
      case 'dashboard': renderDashboard(); break;
      case 'builder': renderBuilder(); break;
      case 'ide': renderIde(); break;
      case 'chat': renderChat(); break;
      case 'inbox': renderInbox(); break;
      case 'approvals': renderApprovals(); break;
      case 'memories': renderMemories(); break;
      case 'settings': renderSettings(); break;
    }
  }

  // ---------- DASHBOARD ----------
  function renderDashboard() {
    const d = state.data;
    const pendingApprovals = d.approvals.filter((a) => a.status === 'pending').length;
    const projFindings = d.findings.filter((f) => f.projectId === state.projectId).length;
    const agentCards = d.agents.map((a) => {
      const title = state.lang === 'ar' ? a.titleAr : a.titleEn;
      const name = state.lang === 'ar' ? a.nameAr : a.name;
      const st = a.status?.state || 'waiting';
      return `
      <div class="card agent-card" style="--agent-color:${esc(a.color)}">
        <div class="agent-head">
          <div class="agent-avatar">${esc(a.code)}</div>
          <div>
            <h3 style="margin:0;font-size:16px">${esc(name)} <span class="dim">(${esc(a.name)})</span></h3>
            <div class="muted" style="font-size:12.5px">${esc(title)}</div>
          </div>
          <span class="tag ${esc(st)}" style="margin-inline-start:auto">${esc(st)}</span>
        </div>
        <div class="role-tags">
          ${a.absorbedRoles.map((r) => `<span class="tag">${esc(r)}</span>`).join('')}
        </div>
        <div class="row-between dim" style="margin-top:8px">
          <span class="mono">${esc(a.runtime)} / ${esc(a.model)}</span>
          <span class="tag ${a.configured ? 'online' : 'pending'}">${esc(a.configured ? t('configured') : t('notConfigured'))}</span>
        </div>
        ${a.status?.activity ? `<div class="muted" style="margin-top:8px;font-size:12px">• ${esc(a.status.activity)}</div>` : ''}
      </div>`;
    }).join('');

    const runsHtml = d.runs.length
      ? d.runs.slice(0, 8).map((r) => `
        <div class="row-between" style="padding:10px 0;border-bottom:1px solid var(--border)">
          <div>
            <strong class="mono">${esc(r.mode.toUpperCase())}</strong> · ${esc(r.projectId)}
            <div class="muted" style="font-size:12.5px">${esc((r.summary || r.prompt || '').slice(0, 120))}</div>
            ${r.error ? `<div style="color:#fca5a5;font-size:12px">${esc(r.error)}</div>` : ''}
          </div>
          <div style="text-align:end">
            <span class="tag ${esc(r.status)}">${esc(r.status)}</span>
            <div class="dim mono">${((r.tokensIn || 0) + (r.tokensOut || 0)).toLocaleString()} tok</div>
          </div>
        </div>`).join('')
      : `<div class="muted">${esc(t('noRunsYet'))}</div>`;

    $('#view-dashboard').innerHTML = `
      <div class="grid-4" style="margin-bottom:16px">
        <div class="card stat-card"><div class="stat-label">${esc(t('statProjects'))}</div><div class="stat-value">${d.projects.length}</div></div>
        <div class="card stat-card"><div class="stat-label">${esc(t('statPendingApprovals'))}</div><div class="stat-value">${pendingApprovals}</div></div>
        <div class="card stat-card"><div class="stat-label">${esc(t('statFindings'))}</div><div class="stat-value">${projFindings}</div></div>
        <div class="card stat-card"><div class="stat-label">${esc(t('statCost'))}</div><div class="stat-value mono">$${Number(d.usage.estimatedCostUsd || 0).toFixed(4)}</div></div>
      </div>
      <div class="grid-2" style="margin-bottom:16px">${agentCards}</div>
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">${esc(t('recentRuns'))}</h2>
          <button class="btn btn-sm btn-primary" id="dashGoBuild">${esc(t('startBuild'))}</button>
        </div>
        ${runsHtml}
      </div>`;
    $('#dashGoBuild').onclick = () => setView('builder');
  }

  // ---------- WEBSITE BUILDER ----------
  function renderBuilder() {
    const activeRun = state.data.runs.find((r) => r.mode === 'build' && r.projectId === state.projectId);
    const logs = activeRun?.logs || [];
    $('#view-builder').innerHTML = `
      <div class="builder-layout">
        <div class="card">
          <h2 class="card-title" style="margin-bottom:6px">${esc(t('builderTitle'))}</h2>
          <p class="muted" style="margin-top:0;font-size:13px">${esc(t('builderHint'))}</p>
          <div class="form-grid">
            <textarea id="buildPrompt" rows="7" placeholder="${esc(t('builderPlaceholder'))}"></textarea>
            <div class="row-between">
              <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--text-muted)">
                <input type="checkbox" id="optAutoFix" checked /> ${esc(t('autoFixLabel'))}
              </label>
              <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--text-muted)">
                <input type="checkbox" id="optForce" /> ${esc(t('forceOverwriteLabel'))}
              </label>
            </div>
            <div class="row-between">
              <button class="btn btn-primary" id="startBuildBtn">${esc(t('startBuild'))}</button>
              <div style="display:flex;gap:8px">
                ${activeRun?.status === 'working' ? `<button class="btn btn-danger btn-sm" id="abortBuildBtn">${esc(t('stopRun'))}</button>` : ''}
                <button class="btn btn-sm" id="builderOpenIde">${esc(t('openInIde'))}</button>
              </div>
            </div>
          </div>
          <h3 style="margin:18px 0 8px;font-size:13.5px">${esc(t('buildLogs'))}</h3>
          <div class="log-list">
            ${logs.length ? logs.map((l) => `<div class="log-item">${esc(l)}</div>`).join('') : `<div class="dim">${esc(t('empty'))}</div>`}
          </div>
        </div>
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">${esc(t('liveStream'))}</h2>
            ${activeRun ? `<span class="tag ${esc(activeRun.status)}">${esc(activeRun.stage || activeRun.status)}</span>` : ''}
          </div>
          <pre class="stream-box" id="streamBox">${esc(state.streamText || '// Real-time AI tokens will stream here...')}</pre>
          ${activeRun?.filesWritten?.length ? `
            <div style="margin-top:12px">
              <div class="dim" style="margin-bottom:6px">Files written:</div>
              <div class="role-tags">${activeRun.filesWritten.map((f) => `<span class="tag done mono">${esc(f)}</span>`).join('')}</div>
            </div>` : ''}
          ${activeRun?.error ? `<div style="margin-top:10px;color:#fca5a5;font-size:12.5px">${esc(activeRun.error)}</div>` : ''}
        </div>
      </div>`;

    $('#startBuildBtn').onclick = async () => {
      const prompt = $('#buildPrompt').value.trim();
      if (!prompt) return toast('اكتب وصف الموقع أولاً / Enter a prompt', 'err');
      try {
        state.streamText = '';
        const run = await api('/api/build', {
          method: 'POST',
          body: JSON.stringify({
            projectId: state.projectId,
            prompt,
            allowAutoFix: $('#optAutoFix').checked,
            forceOverwrite: $('#optForce').checked,
          }),
        });
        state.activeBuildId = run.id;
        toast('بدأ البناء الفعلي / Build started', 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    };
    const ab = $('#abortBuildBtn');
    if (ab) ab.onclick = async () => {
      await api(`/api/runs/${activeRun.id}/abort`, { method: 'POST' });
      toast('تم إيقاف التشغيل', 'ok');
    };
    $('#builderOpenIde').onclick = () => setView('ide');
  }

  // ---------- WEB IDE ----------
  async function loadFiles() {
    try {
      state.files = await api(`/api/projects/${state.projectId}/files`);
    } catch {
      state.files = [];
    }
  }

  function renderFileList() {
    const el = $('#ideFileList');
    if (!el) return;
    el.innerHTML = state.files.length
      ? state.files.map((f) => `
        <button class="file-item ${f.path === state.activeFile ? 'active' : ''}" data-path="${esc(f.path)}">
          <span>${esc(f.path)}</span>
          ${f.manualLock ? '<span title="Manual lock">🔒</span>' : ''}
        </button>`).join('')
      : `<div class="dim" style="padding:8px">${esc(t('empty'))}</div>`;
    el.querySelectorAll('.file-item').forEach((btn) => {
      btn.onclick = () => openFile(btn.dataset.path);
    });
  }

  async function openFile(relPath) {
    try {
      const data = await api(`/api/projects/${state.projectId}/file?path=${encodeURIComponent(relPath)}`);
      state.activeFile = data.path;
      state.fileContent = data.content;
      state.dirty = false;
      if (!state.openTabs.includes(data.path)) state.openTabs.push(data.path);
      renderTabs();
      renderFileList();
      setEditorValue(data.path, data.content);
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function guessLang(p) {
    if (/\.html?$/i.test(p)) return 'html';
    if (/\.css$/i.test(p)) return 'css';
    if (/\.(m|c)?js$/i.test(p)) return 'javascript';
    if (/\.tsx?$/i.test(p)) return 'typescript';
    if (/\.json$/i.test(p)) return 'json';
    if (/\.sql$/i.test(p)) return 'sql';
    if (/\.md$/i.test(p)) return 'markdown';
    if (/\.py$/i.test(p)) return 'python';
    if (/\.php$/i.test(p)) return 'php';
    return 'plaintext';
  }

  function setEditorValue(relPath, content) {
    if (state.monacoEditor && window.monaco) {
      const model = state.monacoEditor.getModel();
      window.monaco.editor.setModelLanguage(model, guessLang(relPath));
      if (model.getValue() !== content) model.setValue(content);
    } else {
      const fb = $('#fallbackEditor');
      if (fb) fb.value = content;
    }
  }

  function getEditorValue() {
    if (state.monacoEditor) return state.monacoEditor.getValue();
    return $('#fallbackEditor')?.value ?? state.fileContent;
  }

  function renderTabs() {
    const el = $('#ideTabs');
    if (!el) return;
    el.innerHTML = state.openTabs.map((p) => `<button class="editor-tab ${p === state.activeFile ? 'active' : ''}" data-path="${esc(p)}">${esc(p.split('/').pop())}</button>`).join('');
    el.querySelectorAll('.editor-tab').forEach((b) => {
      b.onclick = () => openFile(b.dataset.path);
    });
  }

  function refreshPreview() {
    const frame = $('#previewFrame');
    if (frame) {
      frame.style.width = state.previewWidth;
      frame.src = `/preview/${encodeURIComponent(state.projectId)}/index.html?t=${Date.now()}`;
    }
  }

  function initMonaco() {
    const host = $('#monacoHost');
    if (!host) return;
    if (window.require && !state.monacoReady) {
      window.require.config({ paths: { vs: 'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.52.2/min/vs' } });
      window.require(['vs/editor/editor.main'], () => {
        state.monacoReady = true;
        host.innerHTML = '';
        state.monacoEditor = window.monaco.editor.create(host, {
          value: state.fileContent || '// Select or create a file',
          language: state.activeFile ? guessLang(state.activeFile) : 'plaintext',
          theme: 'vs-dark',
          automaticLayout: true,
          minimap: { enabled: false },
          fontSize: 13,
          fontFamily: "'JetBrains Mono', monospace",
        });
        state.monacoEditor.onDidChangeModelContent(() => { state.dirty = true; });
      }, () => {
        host.innerHTML = `<textarea class="fallback-editor" id="fallbackEditor"></textarea>`;
        $('#fallbackEditor').value = state.fileContent;
      });
    } else if (state.monacoReady && window.monaco) {
      host.innerHTML = '';
      state.monacoEditor = window.monaco.editor.create(host, {
        value: state.fileContent || '',
        language: state.activeFile ? guessLang(state.activeFile) : 'plaintext',
        theme: 'vs-dark',
        automaticLayout: true,
        minimap: { enabled: false },
        fontSize: 13,
      });
    } else {
      host.innerHTML = `<textarea class="fallback-editor" id="fallbackEditor"></textarea>`;
      $('#fallbackEditor').value = state.fileContent;
    }
  }

  function renderIde() {
    $('#view-ide').innerHTML = `
      <div class="ide-shell">
        <div class="ide-pane">
          <div class="ide-pane-header">
            <span>${esc(t('filesExplorer'))}</span>
            <div style="display:flex;gap:4px">
              <button class="btn btn-sm" id="newFileBtn" title="New File">+F</button>
              <button class="btn btn-sm" id="newFolderBtn" title="New Folder">+D</button>
              <button class="btn btn-sm" id="scanBtn">${esc(t('runScan'))}</button>
            </div>
          </div>
          <div style="padding:6px;border-bottom:1px solid var(--border);display:flex;gap:4px">
            <input id="ideSearchInput" style="flex:1;min-width:0;padding:5px 8px;font-size:12px" placeholder="${esc(t('searchFiles'))}" />
            <button class="btn btn-sm" id="ideSearchBtn">⌕</button>
          </div>
          <div class="file-list" id="ideFileList"></div>
          <div id="ideFindingsPanel" style="border-top:1px solid var(--border);max-height:150px;overflow-y:auto;padding:6px;font-size:11.5px"></div>
        </div>
        <div class="ide-pane">
          <div class="ide-pane-header">
            <span class="mono">${esc(state.activeFile || 'editor')}</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="btn btn-sm" id="exportZipBtn">${esc(t('exportZip'))}</button>
              <button class="btn btn-sm" id="pushGhBtn">${esc(t('pushGithub'))}</button>
              <button class="btn btn-sm" id="deployVercelBtn">${esc(t('deployVercel'))}</button>
              <button class="btn btn-sm" id="historyBtn">${esc(t('diffHistory'))}</button>
              <button class="btn btn-sm btn-danger" id="delFileBtn">${esc(t('delete'))}</button>
              <button class="btn btn-sm btn-primary" id="saveFileBtn">${esc(t('saveFile'))}</button>
            </div>
          </div>
          <div class="editor-tabs" id="ideTabs"></div>
          <div class="monaco-wrap" id="monacoHost"></div>
        </div>
        <div class="ide-pane">
          <div class="ide-pane-header">
            <span>${esc(t('livePreview'))}</span>
            <div class="preview-toolbar">
              <button class="btn btn-sm" data-pw="375px">M</button>
              <button class="btn btn-sm" data-pw="768px">T</button>
              <button class="btn btn-sm" data-pw="100%">D</button>
              <button class="btn btn-sm" id="refreshPrevBtn">${esc(t('refresh'))}</button>
            </div>
          </div>
          <div class="preview-wrap">
            <iframe class="preview-frame" id="previewFrame" sandbox="allow-scripts allow-forms allow-modals" title="Sandboxed Live Preview"></iframe>
          </div>
        </div>
      </div>`;

    renderFileList();
    renderTabs();
    initMonaco();
    refreshPreview();

    const renderFindingsPanel = () => {
      const panel = $('#ideFindingsPanel');
      if (!panel) return;
      const list = (state.data.findings || []).filter((f) => f.projectId === state.projectId);
      if (!list.length) {
        panel.innerHTML = `<div class="dim">Security: 0 findings</div>`;
        return;
      }
      panel.innerHTML = `<div style="font-weight:700;margin-bottom:4px;color:#fca5a5">Security (${list.length})</div>` +
        list.slice(0, 12).map((f) => `<div style="padding:3px 0;border-bottom:1px solid var(--border)"><span class="tag ${esc(f.severity)}">${esc(f.severity)}</span> <span class="mono">${esc(f.filePath)}:${f.lineNumber}</span> ${esc(f.title)}</div>`).join('');
    };
    renderFindingsPanel();

    $('#exportZipBtn').onclick = () => {
      window.location.href = `/api/projects/${encodeURIComponent(state.projectId)}/export.zip`;
    };
    $('#deployVercelBtn').onclick = () => {
      showModal(`${t('deployVercel')}: ${state.projectId}`, `
        <div class="form-grid">
          <p class="muted" style="margin:0;font-size:12.5px">Requires server-side <code>VERCEL_TOKEN</code> in <code>.env</code>.</p>
          <div class="form-field"><label>Vercel Project Name</label><input id="vcName" value="${esc(state.projectId)}" /></div>
          <div class="form-field"><label>Target</label><select id="vcTarget"><option value="preview">preview</option><option value="production">production</option></select></div>
          <button class="btn btn-primary" id="vcConfirmBtn">${esc(t('deployVercel'))}</button>
        </div>`);
      $('#vcConfirmBtn').onclick = async () => {
        const btn = $('#vcConfirmBtn');
        btn.disabled = true;
        try {
          const res = await api(`/api/projects/${encodeURIComponent(state.projectId)}/vercel/deploy`, {
            method: 'POST',
            body: JSON.stringify({
              projectName: $('#vcName').value.trim() || state.projectId,
              target: $('#vcTarget').value,
              ambassadorApproved: true,
            }),
          });
          $('#modalRoot').classList.add('hidden');
          toast(`Deployed: ${res.url || res.readyState}`, 'ok');
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          btn.disabled = false;
        }
      };
    };
    $('#pushGhBtn').onclick = () => {
      showModal(`${t('pushGithub')}: ${state.projectId}`, `
        <div class="form-grid">
          <p class="muted" style="margin:0;font-size:12.5px">Requires server-side <code>GITHUB_TOKEN</code> in <code>.env</code>.</p>
          <div class="form-field"><label>Repository (owner/repo)</label><input id="ghRepo" placeholder="tk-widaa/my-site" /></div>
          <div class="form-field"><label>Branch</label><input id="ghBranch" value="main" /></div>
          <div class="form-field"><label>Commit message</label><input id="ghMsg" value="Update ${esc(state.projectId)} from AWLAD ALTAHER" /></div>
          <button class="btn btn-primary" id="ghConfirmBtn">${esc(t('pushGithub'))}</button>
        </div>`);
      $('#ghConfirmBtn').onclick = async () => {
        const btn = $('#ghConfirmBtn');
        btn.disabled = true;
        try {
          const res = await api(`/api/projects/${encodeURIComponent(state.projectId)}/github/push`, {
            method: 'POST',
            body: JSON.stringify({
              repo: $('#ghRepo').value.trim(),
              branch: $('#ghBranch').value.trim() || 'main',
              commitMessage: $('#ghMsg').value.trim(),
              ambassadorApproved: true,
            }),
          });
          $('#modalRoot').classList.add('hidden');
          toast(`Pushed ${res.files.length} file(s) to ${res.repo}`, 'ok');
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          btn.disabled = false;
        }
      };
    };

    $('#saveFileBtn').onclick = async () => {
      if (!state.activeFile) return;
      try {
        await api(`/api/projects/${state.projectId}/file`, {
          method: 'PUT',
          body: JSON.stringify({ path: state.activeFile, content: getEditorValue() }),
        });
        state.dirty = false;
        toast('Saved', 'ok');
        refreshPreview();
      } catch (err) {
        toast(err.message, 'err');
      }
    };
    $('#newFileBtn').onclick = async () => {
      const name = prompt('Relative file path (e.g. index.html or js/util.js):');
      if (!name) return;
      try {
        await api(`/api/projects/${state.projectId}/file`, {
          method: 'PUT',
          body: JSON.stringify({ path: name, content: '' }),
        });
        await loadFiles();
        await openFile(name);
      } catch (err) {
        toast(err.message, 'err');
      }
    };
    $('#newFolderBtn').onclick = async () => {
      const name = prompt('Relative folder path (e.g. assets/icons):');
      if (!name) return;
      try {
        await api(`/api/projects/${state.projectId}/folder`, {
          method: 'POST',
          body: JSON.stringify({ path: name }),
        });
        toast(`Created folder ${name}`, 'ok');
        await loadFiles();
        renderFileList();
      } catch (err) {
        toast(err.message, 'err');
      }
    };
    $('#delFileBtn').onclick = async () => {
      if (!state.activeFile) return;
      if (!confirm(`Delete "${state.activeFile}"?`)) return;
      try {
        await api(`/api/projects/${state.projectId}/file?path=${encodeURIComponent(state.activeFile)}`, { method: 'DELETE' });
        state.openTabs = state.openTabs.filter((p) => p !== state.activeFile);
        state.activeFile = state.openTabs[0] || null;
        await loadFiles();
        renderIde();
        toast('Deleted', 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    };
    $('#ideSearchBtn').onclick = async () => {
      const q = $('#ideSearchInput').value.trim();
      if (!q) return;
      const matches = await api(`/api/projects/${state.projectId}/search?q=${encodeURIComponent(q)}`);
      showModal(`Search: "${q}" (${matches.length})`, matches.length
        ? matches.map((m) => `<div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:12px"><strong class="mono">${esc(m.path)}:${m.line}</strong><div class="muted mono">${esc(m.text)}</div></div>`).join('')
        : `<p class="muted">${esc(t('empty'))}</p>`);
    };
    $('#scanBtn').onclick = async () => {
      try {
        const res = await api(`/api/projects/${state.projectId}/scan`, { method: 'POST' });
        state.data.findings = [
          ...(state.data.findings || []).filter((f) => f.projectId !== state.projectId),
          ...res.findings,
        ];
        renderFindingsPanel();
        toast(`Security scan: ${res.findings.length} finding(s)`, res.findings.length ? 'err' : 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    };
    $('#historyBtn').onclick = async () => {
      if (!state.activeFile) return;
      const hist = await api(`/api/projects/${state.projectId}/history?path=${encodeURIComponent(state.activeFile)}`);
      showModal(`History: ${state.activeFile}`, hist.length
        ? hist.map((h, i) => `<div class="card" style="margin-bottom:8px"><div class="row-between"><div class="dim">v${h.version} · ${esc(h.actor)} · ${esc(h.timestamp)}</div><button class="btn btn-sm btn-primary" data-restore-idx="${i}">${esc(t('restore'))}</button></div><pre class="stream-box" style="height:120px">${esc(h.content.slice(0, 1200))}</pre></div>`).join('')
        : `<p class="muted">${esc(t('empty'))}</p>`);
      document.querySelectorAll('[data-restore-idx]').forEach((b) => {
        b.onclick = async () => {
          const snap = hist[Number(b.dataset.restoreIdx)];
          if (!snap) return;
          await api(`/api/projects/${state.projectId}/file`, {
            method: 'PUT',
            body: JSON.stringify({ path: state.activeFile, content: snap.content }),
          });
          $('#modalRoot').classList.add('hidden');
          await openFile(state.activeFile);
          refreshPreview();
          toast(`Restored v${snap.version}`, 'ok');
        };
      });
    };
    $('#refreshPrevBtn').onclick = refreshPreview;
    document.querySelectorAll('[data-pw]').forEach((b) => {
      b.onclick = () => { state.previewWidth = b.dataset.pw; refreshPreview(); };
    });
  }

  // ---------- CHAT ----------
  function renderChat() {
    const channels = [
      { id: 'team', label: t('channelTeam') },
      { id: 'widaa', label: t('channelWidaa') },
      { id: 'georgina', label: t('channelGeorgina') },
      { id: 'internal', label: t('channelInternal') },
    ];
    const msgs = (state.data.messages || []).filter((m) => m.channel === state.chatChannel && m.projectId === state.projectId);
    $('#view-chat').innerHTML = `
      <div class="chat-shell">
        <div class="card chat-channels">
          ${channels.map((c) => `<button class="nav-item ${c.id === state.chatChannel ? 'active' : ''}" data-ch="${esc(c.id)}">${esc(c.label)}</button>`).join('')}
        </div>
        <div class="card chat-main" style="padding:0">
          <div class="chat-messages" id="chatMessages">
            ${msgs.length ? msgs.map((m) => `
              <div class="msg ${esc(m.sender)}">
                <div class="msg-meta">${esc(m.sender.toUpperCase())} → ${esc((m.recipient || '').toUpperCase())}</div>
                <div>${esc(m.content)}</div>
              </div>`).join('') : `<div class="muted">${esc(t('empty'))}</div>`}
          </div>
          ${state.chatChannel !== 'internal' ? `
            <div class="chat-composer">
              <textarea id="chatInput" placeholder="${esc(t('typeMessage'))}"></textarea>
              <button class="btn btn-primary" id="chatSendBtn">${esc(t('send'))}</button>
            </div>` : ''}
        </div>
      </div>`;

    document.querySelectorAll('[data-ch]').forEach((b) => {
      b.onclick = () => { state.chatChannel = b.dataset.ch; renderChat(); };
    });
    const sendBtn = $('#chatSendBtn');
    if (sendBtn) {
      sendBtn.onclick = async () => {
        const message = $('#chatInput').value.trim();
        if (!message) return;
        sendBtn.disabled = true;
        try {
          if (state.chatChannel === 'team') {
            await api('/api/group-chat', { method: 'POST', body: JSON.stringify({ projectId: state.projectId, message }) });
          } else {
            await api('/api/chat', { method: 'POST', body: JSON.stringify({ agentId: state.chatChannel, projectId: state.projectId, message }) });
          }
          $('#chatInput').value = '';
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          sendBtn.disabled = false;
        }
      };
    }
    const box = $('#chatMessages');
    if (box) box.scrollTop = box.scrollHeight;
  }

  // ---------- INBOX ----------
  function renderInbox() {
    const items = state.data.inbox || [];
    $('#view-inbox').innerHTML = `
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">${esc(t('inboxTitle'))}</h2>
          <button class="btn btn-sm btn-primary" id="runProactiveBtn">${esc(t('runProactiveNow'))}</button>
        </div>
        <div class="stack">
          ${items.length ? items.map((i) => `
            <div class="card" style="background:var(--bg-elevated)">
              <div class="row-between">
                <div><strong>${esc(i.title)}</strong> <span class="tag ${esc(i.priority)}">${esc(i.priority)}</span> <span class="tag">${esc(i.agentId)}</span></div>
                <span class="tag">${esc(i.status)}</span>
              </div>
              <p style="white-space:pre-wrap;margin:8px 0">${esc(i.body)}</p>
              ${i.reply ? `<div class="dim">Reply: ${esc(i.reply)}</div>` : `
                <div style="display:flex;gap:8px;margin-top:8px">
                  <input style="flex:1" data-reply-input="${esc(i.id)}" placeholder="${esc(t('replyPlaceholder'))}" />
                  <button class="btn btn-sm btn-primary" data-reply-btn="${esc(i.id)}">${esc(t('send'))}</button>
                </div>`}
            </div>`).join('') : `<div class="muted">${esc(t('empty'))}</div>`}
        </div>
      </div>`;

    $('#runProactiveBtn').onclick = async () => {
      try {
        const res = await api('/api/proactive/run', { method: 'POST', body: JSON.stringify({ projectId: state.projectId }) });
        toast(res.skipped ? res.reason : 'Proactive insight added', res.skipped ? 'info' : 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    };
    document.querySelectorAll('[data-reply-btn]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.replyBtn;
        const reply = document.querySelector(`[data-reply-input="${id}"]`).value.trim();
        if (!reply) return;
        await api(`/api/inbox/${id}`, { method: 'PATCH', body: JSON.stringify({ reply }) });
        toast('Reply sent', 'ok');
      };
    });
  }

  // ---------- APPROVALS ----------
  function renderApprovals() {
    const approvals = state.data.approvals || [];
    const grants = state.data.grants || [];
    $('#view-approvals').innerHTML = `
      <div class="stack">
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">${esc(t('approvalsTitle'))}</h2>
            <button class="btn btn-sm btn-primary" id="newApprovalBtn">${esc(t('newApproval'))}</button>
          </div>
          ${approvals.length ? approvals.map((a) => `
            <div class="card" style="background:var(--bg-elevated);margin-bottom:10px">
              <div class="row-between">
                <strong>${esc(a.actionName)}</strong>
                <span class="tag ${esc(a.status)}">${esc(a.status)}</span>
              </div>
              <div class="dim" style="margin:4px 0">Agent: ${esc(a.requestingAgent)} · Target: ${esc(a.targetSystem)} · Reversible: ${a.reversible ? 'Yes' : 'No'} · Est. Cost: $${Number(a.estimatedCostUsd || 0).toFixed(2)}</div>
              <p style="margin:6px 0">${esc(a.reason)} ${a.description ? `— ${esc(a.description)}` : ''}</p>
              ${a.risks ? `<div class="muted" style="font-size:12px">Risks: ${esc(a.risks)}</div>` : ''}
              ${a.ambassadorNote ? `<div class="dim" style="font-size:12px">Note: ${esc(a.ambassadorNote)}</div>` : ''}
              ${a.status === 'pending' || a.status === 'clarification_requested' ? `
                <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
                  <button class="btn btn-sm btn-success" data-decide="approved" data-id="${esc(a.id)}">${esc(t('approve'))}</button>
                  <button class="btn btn-sm" data-decide="clarification_requested" data-id="${esc(a.id)}">${esc(t('clarify'))}</button>
                  <button class="btn btn-sm btn-danger" data-decide="rejected" data-id="${esc(a.id)}">${esc(t('reject'))}</button>
                </div>` : ''}
            </div>`).join('') : `<div class="muted">${esc(t('empty'))}</div>`}
        </div>
        <div class="card">
          <h2 class="card-title" style="margin-bottom:12px">${esc(t('activeGrants'))}</h2>
          ${grants.length ? grants.map((g) => `
            <div class="row-between" style="padding:8px 0;border-bottom:1px solid var(--border)">
              <div class="mono">${esc(g.agentId)} · ${esc(g.scope)} · ${esc(g.target)}</div>
              ${g.revokedAt ? `<span class="tag rejected">revoked</span>` : `<button class="btn btn-sm btn-danger" data-revoke="${esc(g.id)}">${esc(t('revoke'))}</button>`}
            </div>`).join('') : `<div class="muted">${esc(t('empty'))}</div>`}
        </div>
      </div>`;

    $('#newApprovalBtn').onclick = () => {
      showModal(t('newApproval'), `
        <div class="form-grid">
          <div class="form-field"><label>Agent</label><select id="apAgent"><option value="widaa">widaa</option><option value="georgina">georgina</option></select></div>
          <div class="form-field"><label>Action Name</label><input id="apName" placeholder="Deploy production site" /></div>
          <div class="form-field"><label>Target System</label><input id="apTarget" value="vercel" /></div>
          <div class="form-field"><label>Permission Scope</label><select id="apScope"><option value="deploy_access">deploy_access</option><option value="github_access">github_access</option><option value="db_write">db_write</option><option value="one_time">one_time</option></select></div>
          <div class="form-field"><label>Reason</label><textarea id="apReason" rows="2"></textarea></div>
          <button class="btn btn-primary" id="apCreateBtn">${esc(t('create'))}</button>
        </div>`);
      $('#apCreateBtn').onclick = async () => {
        await api('/api/approvals', {
          method: 'POST',
          body: JSON.stringify({
            projectId: state.projectId,
            requestingAgent: $('#apAgent').value,
            actionName: $('#apName').value.trim() || 'Requested Action',
            targetSystem: $('#apTarget').value.trim() || 'external',
            requiredPermissions: [$('#apScope').value],
            reason: $('#apReason').value.trim(),
          }),
        });
        $('#modalRoot').classList.add('hidden');
        state.data = await api('/api/bootstrap');
        renderApprovals();
      };
    };
    document.querySelectorAll('[data-decide]').forEach((btn) => {
      btn.onclick = async () => {
        const decision = btn.dataset.decide;
        const note = decision === 'clarification_requested' ? (prompt('Clarification question:') || '') : '';
        await api(`/api/approvals/${btn.dataset.id}/decide`, { method: 'POST', body: JSON.stringify({ decision, note }) });
        state.data = await api('/api/bootstrap');
        renderApprovals();
        toast('Decision recorded', 'ok');
      };
    });
    document.querySelectorAll('[data-revoke]').forEach((btn) => {
      btn.onclick = async () => {
        await api(`/api/grants/${btn.dataset.revoke}/revoke`, { method: 'POST' });
        state.data = await api('/api/bootstrap');
        renderApprovals();
      };
    });
  }

  // ---------- MEMORIES & AUDIT ----------
  async function loadMemoriesAndAudit() {
    const [mems, audit] = await Promise.all([
      api(`/api/memories/${state.memAgent}`),
      api('/api/audit'),
    ]);
    state.currentMemories = mems;
    state.auditData = audit;
    renderMemories();
  }

  function renderMemories() {
    const mems = state.currentMemories || [];
    const audit = state.auditData || { entries: [], integrity: { valid: true, count: 0 } };
    $('#view-memories').innerHTML = `
      <div class="grid-2">
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">${esc(t('memoriesTitle'))}</h2>
            <select id="memAgentSel">
              <option value="widaa" ${state.memAgent === 'widaa' ? 'selected' : ''}>WIDAA</option>
              <option value="georgina" ${state.memAgent === 'georgina' ? 'selected' : ''}>GEORGINA</option>
            </select>
          </div>
          <div style="display:flex;gap:8px;margin-bottom:12px">
            <input id="newMemInput" style="flex:1" placeholder="Memory content..." />
            <button class="btn btn-sm btn-primary" id="addMemBtn">${esc(t('addMemory'))}</button>
          </div>
          <div class="stack">
            ${mems.length ? mems.map((m) => `
              <div class="row-between" style="padding:8px;background:var(--bg-elevated);border-radius:8px">
                <div><span class="tag">${esc(m.type)}</span> ${esc(m.content)}</div>
                <button class="btn btn-sm btn-danger" data-del-mem="${esc(m.id)}">${esc(t('delete'))}</button>
              </div>`).join('') : `<div class="muted">${esc(t('empty'))}</div>`}
          </div>
        </div>
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">${esc(t('auditTitle'))}</h2>
            <span class="tag ${audit.integrity?.valid ? 'online' : 'failed'}">${audit.integrity?.valid ? 'CHAIN VALID' : 'BROKEN'} (${audit.integrity?.count || 0})</span>
          </div>
          <div class="stack" style="max-height:460px;overflow:auto">
            ${audit.entries.length ? audit.entries.map((e) => `
              <div style="padding:7px 9px;background:var(--bg-elevated);border-radius:6px;font-size:12px">
                <div class="mono"><strong>#${e.seq}</strong> ${esc(e.actor)} · ${esc(e.action)} → ${esc(e.target)}</div>
                <div class="dim mono">${esc(e.timestamp)} · ${esc((e.hash || '').slice(0, 12))}</div>
              </div>`).join('') : `<div class="muted">${esc(t('empty'))}</div>`}
          </div>
        </div>
      </div>`;

    $('#memAgentSel').onchange = (e) => { state.memAgent = e.target.value; loadMemoriesAndAudit(); };
    $('#addMemBtn').onclick = async () => {
      const content = $('#newMemInput').value.trim();
      if (!content) return;
      await api(`/api/memories/${state.memAgent}`, { method: 'POST', body: JSON.stringify({ content, type: 'preference', importance: 4 }) });
      loadMemoriesAndAudit();
    };
    document.querySelectorAll('[data-del-mem]').forEach((b) => {
      b.onclick = async () => {
        await api(`/api/memories/${state.memAgent}/${b.dataset.delMem}`, { method: 'DELETE' });
        loadMemoriesAndAudit();
      };
    });
  }

  // ---------- SETTINGS & INTEGRATIONS ----------
  function renderSettings() {
    const s = state.data.settings;
    const ints = state.data.integrations || {};
    const providers = ['anthropic', 'openai', 'gemini', 'openrouter', 'custom'];
    $('#view-settings').innerHTML = `
      <div class="grid-2">
        <div class="card">
          <h2 class="card-title" style="margin-bottom:12px">${esc(t('settingsTitle'))}</h2>
          <div class="form-grid">
            <div class="form-field"><label>Anthropic API Key (${s.providersConfigured.anthropic ? '✓' : '—'})</label><input id="keyAnthropic" type="password" placeholder="${s.providersConfigured.anthropic ? '********' : 'sk-ant-...'}" /></div>
            <div class="form-field"><label>OpenAI API Key (${s.providersConfigured.openai ? '✓' : '—'})</label><input id="keyOpenai" type="password" placeholder="${s.providersConfigured.openai ? '********' : 'sk-...'}" /></div>
            <div class="form-field"><label>Gemini API Key (${s.providersConfigured.gemini ? '✓' : '—'})</label><input id="keyGemini" type="password" placeholder="${s.providersConfigured.gemini ? '********' : 'AIza...'}" /></div>
            <div class="form-field"><label>OpenRouter API Key (${s.providersConfigured.openrouter ? '✓' : '—'})</label><input id="keyOpenrouter" type="password" placeholder="${s.providersConfigured.openrouter ? '********' : 'sk-or-...'}" /></div>
            <div class="form-field"><label>Custom / Ollama Base URL</label><input id="customBaseUrl" value="${esc(s.customBaseUrl || '')}" placeholder="http://localhost:11434/v1" /></div>
            <hr style="border-color:var(--border);width:100%" />
            <div class="grid-2">
              <div class="form-field"><label>WIDAA Provider</label><select id="wProv">${providers.map((p) => `<option ${s.agents.widaa.provider === p ? 'selected' : ''}>${p}</option>`).join('')}</select></div>
              <div class="form-field"><label>WIDAA Model</label><input id="wModel" value="${esc(s.agents.widaa.model || '')}" placeholder="default" /></div>
              <div class="form-field"><label>GEORGINA Provider</label><select id="gProv">${providers.map((p) => `<option ${s.agents.georgina.provider === p ? 'selected' : ''}>${p}</option>`).join('')}</select></div>
              <div class="form-field"><label>GEORGINA Model</label><input id="gModel" value="${esc(s.agents.georgina.model || '')}" placeholder="default" /></div>
            </div>
            <div class="grid-2">
              <div class="form-field"><label>Daily Token Budget</label><input id="dailyBudget" type="number" value="${s.budgets.dailyTokenBudget}" /></div>
              <div class="form-field"><label>Proactive Interval (min)</label><input id="proInterval" type="number" value="${s.proactive.intervalMinutes}" /></div>
            </div>
            <label style="display:flex;align-items:center;gap:8px;font-size:13px"><input type="checkbox" id="proEnabled" ${s.proactive.enabled ? 'checked' : ''} /> Enable Scheduled Proactive Reviews</label>
            <button class="btn btn-primary" id="saveSettingsBtn">${esc(t('saveSettings'))}</button>
          </div>
        </div>
        <div class="card">
          <h2 class="card-title" style="margin-bottom:12px">${esc(t('integrationsTitle'))}</h2>
          <div class="stack">
            ${Object.entries(ints).map(([key, info]) => `
              <div class="card" style="background:var(--bg-elevated)">
                <div class="row-between">
                  <strong>${esc(info.name)}</strong>
                  <span class="tag ${info.configured ? 'online' : 'pending'}">${esc(info.configured ? t('configured') : t('notConfigured'))}</span>
                </div>
                <p class="muted" style="font-size:12.5px;margin:6px 0">${esc(info.note)}</p>
                <button class="btn btn-sm" data-verify="${esc(key)}">${esc(t('verify'))}</button>
              </div>`).join('')}
          </div>
        </div>
      </div>`;

    $('#saveSettingsBtn').onclick = async () => {
      try {
        const patch = {
          customBaseUrl: $('#customBaseUrl').value.trim(),
          keys: {
            anthropic: $('#keyAnthropic').value.trim() || undefined,
            openai: $('#keyOpenai').value.trim() || undefined,
            gemini: $('#keyGemini').value.trim() || undefined,
            openrouter: $('#keyOpenrouter').value.trim() || undefined,
          },
          agents: {
            widaa: { provider: $('#wProv').value, model: $('#wModel').value.trim() },
            georgina: { provider: $('#gProv').value, model: $('#gModel').value.trim() },
          },
          budgets: { dailyTokenBudget: Number($('#dailyBudget').value) },
          proactive: { enabled: $('#proEnabled').checked, intervalMinutes: Number($('#proInterval').value) },
        };
        await api('/api/settings', { method: 'PUT', body: JSON.stringify(patch) });
        state.data = await api('/api/bootstrap');
        toast('Settings saved', 'ok');
        renderAll();
      } catch (err) {
        toast(err.message, 'err');
      }
    };
    document.querySelectorAll('[data-verify]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          const res = await api(`/api/integrations/${btn.dataset.verify}/verify`, { method: 'POST' });
          toast(`Connected: ${res.login || res.username || 'OK'}`, 'ok');
        } catch (err) {
          toast(err.message, 'err');
        }
      };
    });
  }

  // ---------- MODAL ----------
  function showModal(title, bodyHtml) {
    const root = $('#modalRoot');
    root.classList.remove('hidden');
    root.innerHTML = `<div class="modal-box"><div class="card-header"><h3 class="card-title">${esc(title)}</h3><button class="icon-btn" id="closeModal">×</button></div>${bodyHtml}</div>`;
    $('#closeModal').onclick = () => root.classList.add('hidden');
    root.onclick = (e) => { if (e.target === root) root.classList.add('hidden'); };
  }

  // ---------- GLOBAL EVENTS ----------
  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.onclick = () => setView(btn.dataset.view);
    });
    $('#langToggle').onclick = async () => {
      const next = state.lang === 'ar' ? 'en' : 'ar';
      applyLang(next);
      try {
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ ui: { language: next } }) });
      } catch {
        // ignore
      }
    };
    $('#mobileMenuBtn').onclick = () => $('#sidebar').classList.toggle('open');
    $('#projectSelect').onchange = (e) => {
      state.projectId = e.target.value;
      state.activeFile = null;
      state.openTabs = [];
      renderCurrentView();
      if (state.view === 'ide') loadFiles().then(renderIde);
    };
    $('#newProjectBtn').onclick = () => {
      showModal(t('newProject'), `
        <div class="form-grid">
          <div class="form-field"><label>${esc(t('projectName'))}</label><input id="npName" placeholder="my-website" /></div>
          <div class="form-field"><label>Description</label><textarea id="npDesc" rows="3"></textarea></div>
          <button class="btn btn-primary" id="npCreate">${esc(t('create'))}</button>
        </div>`);
      $('#npCreate').onclick = async () => {
        try {
          const p = await api('/api/projects', {
            method: 'POST',
            body: JSON.stringify({ name: $('#npName').value, description: $('#npDesc').value, language: state.lang }),
          });
          state.projectId = p.id;
          $('#modalRoot').classList.add('hidden');
          state.data = await api('/api/bootstrap');
          renderAll();
          toast(`Created ${p.id}`, 'ok');
        } catch (err) {
          toast(err.message, 'err');
        }
      };
    };

    const loginForm = $('#loginForm');
    if (loginForm) {
      loginForm.onsubmit = async (e) => {
        e.preventDefault();
        const btn = $('#loginSubmitBtn');
        const pw = $('#loginPassword').value;
        btn.disabled = true;
        try {
          await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ password: pw }) });
          $('#loginPassword').value = '';
          hideLoginGate();
          await bootstrap();
        } catch (err) {
          showLoginGate(err.message);
        } finally {
          btn.disabled = false;
        }
      };
    }
    const logoutBtn = $('#logoutBtn');
    if (logoutBtn) {
      logoutBtn.onclick = async () => {
        try {
          await api('/api/auth/logout', { method: 'POST' });
          state.data = null;
          showLoginGate();
        } catch (err) {
          toast(err.message, 'err');
        }
      };
    }

    bootstrap();
  });
})();
