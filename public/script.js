(() => {
  // ===== State =====
  const state = {
    template: null,
    cacheId: null,
    columns: [],
    rowCount: 0,
    validCount: 0,
    phoneCol: null,
    nameCol: null,
    nameColGuess: null,
    varColumns: [],
    preview: [],
    buttonParam: { mode: 'fixed', value: '', column: null },
  };

  // ===== Chat state =====
  let currentContact = null;
  let chatMessages = [];
  let chatPollTimer = null;
  let contactPollTimer = null;
  let displayedMessageIds = new Set();
  let replyTemplates = [];
  let replyingTo = null;
  let currentReplyMode = 'freeform';
  let selectedReplyTemplate = null;
  let allContacts = [];
  let contactFilter = 'needs_reply';
  let teamMembers = [];
  let activeAgent = localStorage.getItem('netpack_active_agent') || '';

  // ===== Keyboard-aware viewport height =====
  // On Android, an installed/standalone PWA's layout viewport (100vh/100dvh)
  // does NOT shrink when the on-screen keyboard opens — only
  // window.visualViewport does. Since .frame is sized with 100vh/100dvh,
  // opening the keyboard while the reply/template area is focused pushed
  // that area down behind the keyboard instead of resizing above it. This
  // tracks the real visible height in a CSS variable that .frame uses
  // instead, so the reply bar always stays pinned just above the keyboard.
  function setupKeyboardAwareViewport() {
    const root = document.documentElement;
    function update() {
      const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
      root.style.setProperty('--app-height', `${h}px`);
    }
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', update);
      window.visualViewport.addEventListener('scroll', update);
    } else {
      window.addEventListener('resize', update);
    }
    update();
  }
  setupKeyboardAwareViewport();

  // ===== Utility: time / date formatting for chat list =====
  function formatContactTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const now = new Date();
    const isToday = d.toDateString() === now.toDateString();
    if (isToday) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
    const sameYear = d.getFullYear() === now.getFullYear();
    return d.toLocaleDateString([], sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function formatDayDivider(iso) {
    const d = new Date(iso);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return 'Today';
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { month: 'long', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  }

  function contactPreviewHtml(c) {
    if (!c.last_content && !c.last_media_type) return '<span style="opacity:.6">No messages yet</span>';
    let text = c.last_content || '';
    if (c.last_media_type && c.last_media_type !== 'text' && c.last_media_type !== 'personal_reply') {
      const icons = { image: '📷 Photo', document: '📎 Document', audio: '🎤 Audio', video: '🎥 Video' };
      text = icons[c.last_media_type] || `📎 ${c.last_media_type}`;
    }
    text = escapeHtml(text || '').slice(0, 50);
    let agentTag = '';
    if (c.last_direction === 'outgoing' && c.last_agent_name) {
      agentTag = `<span class="agent-tag-preview">${escapeHtml(c.last_agent_name)}: </span>`;
    }
    let tick = '';
    if (c.last_direction === 'outgoing') {
      const statusIcon = c.last_status === 'read' ? '✓✓' : c.last_status === 'delivered' ? '✓✓' : '✓';
      const tickColor = c.last_status === 'read' ? 'color:#53BDEB;' : '';
      tick = `<span class="preview-tick" style="${tickColor}">${statusIcon}</span>`;
      return `${tick}${agentTag}<span>${text}</span>`;
    }
    return `<span>${text}</span>`;
  }

  // ===== Utility: Generate consistent colour from string =====
  function stringToColor(str) {
    if (!str) return '#25D366';
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }
    const hue = Math.abs(hash % 360);
    // Slightly muted but vibrant colours
    return `hsl(${hue}, 75%, 55%)`;
  }

  function getInitials(name) {
    if (!name) return '?';
    const parts = name.trim().split(/\s+/);
    if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
    return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
  }

  // ===== Navigation =====
  function goToStep(n) {
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('is-active', p.dataset.panel == n));
    document.querySelectorAll('.rail-step').forEach(s => {
      const stepNum = Number(s.dataset.step);
      s.classList.toggle('is-active', stepNum === n);
      s.classList.toggle('is-done', stepNum < n);
    });
    // The CSS has a whole ".stage.chat-stage" ruleset for the full-screen,
    // properly height-contained chat layout (it's what keeps the reply box
    // pinned to the bottom instead of floating below the message list) —
    // but nothing was ever adding/removing that class. Fixed here.
    document.getElementById('mainStage').classList.toggle('chat-stage', n === 5);
    if (n === 3) renderMatchStep();
    if (n === 4) renderSendSummary();
    if (n === 5) {
      loadContacts();
      const chatContainer = document.getElementById('chatContainer');
      if (chatContainer) chatContainer.classList.remove('conv-open');
      const messagesContainer = document.getElementById('messagesContainer');
      if (messagesContainer) messagesContainer.innerHTML = '<div class="hint">Choose a contact</div>';
      const chatName = document.getElementById('chatName');
      if (chatName) chatName.textContent = 'Select a contact';
      const chatStatus = document.getElementById('chatStatus');
      if (chatStatus) chatStatus.textContent = 'Click a conversation';
      const replyArea = document.getElementById('replyArea');
      if (replyArea) replyArea.hidden = true;
      currentContact = null;
      if (contactPollTimer) clearInterval(contactPollTimer);
      contactPollTimer = setInterval(() => { if (!currentContact) loadContacts(); }, 4000);
    }
    if (n === 6) loadCampaignHistory();
    if (n !== 5 && chatPollTimer) { clearInterval(chatPollTimer); chatPollTimer = null; }
    if (n !== 5 && contactPollTimer) { clearInterval(contactPollTimer); contactPollTimer = null; }
  }

  document.querySelectorAll('.rail-step').forEach(btn => {
    btn.addEventListener('click', () => goToStep(Number(btn.dataset.step)));
  });
  document.querySelectorAll('[data-back]').forEach(btn => {
    btn.addEventListener('click', () => goToStep(Number(btn.dataset.back)));
  });

  // ===== Templates (Step 1) – unchanged =====
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.toggle('is-active', t === tab));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('is-active', p.dataset.tabPanel === tab.dataset.tab));
    });
  });

  function countVars(bodyText) {
    const matches = bodyText.match(/\{\{\s*\d+\s*\}\}/g) || [];
    return new Set(matches).size;
  }

  function selectTemplate(name, language, bodyText, copyCodeExample) {
    state.template = {
      name, language, bodyText: bodyText || '', varCount: countVars(bodyText || ''),
      hasCopyCode: !!copyCodeExample,
      copyCodeExample: copyCodeExample || '',
    };
    state.buttonParam = { mode: 'fixed', value: copyCodeExample || '', column: null };
    document.querySelectorAll('.template-item').forEach(el => el.classList.toggle('is-selected', el.dataset.name === name));
    document.getElementById('selectedTemplateSummary').textContent = `Selected: ${name} (${language})`;
    document.getElementById('toStep2').disabled = false;
  }

  document.getElementById('refreshTemplates').addEventListener('click', async () => {
    const hint = document.getElementById('templateFetchHint');
    const list = document.getElementById('templateList');
    hint.textContent = 'Fetching…';
    hint.className = 'hint';
    try {
      const res = await fetch('/api/templates');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || data.error || 'Failed to fetch');
      list.innerHTML = '';
      const templates = data.data || [];
      if (templates.length === 0) {
        hint.textContent = 'No templates found.';
        return;
      }
      hint.textContent = `${templates.length} template(s) found — click one.`;
      templates.forEach(t => {
        const bodyComp = (t.components || []).find(c => c.type === 'BODY');
        let copyCodeExample = '';
        const findCopyCode = (comp) => {
          if (!comp) return null;
          if (comp.type === 'COPY_CODE') return comp;
          if (comp.buttons && Array.isArray(comp.buttons)) {
            return comp.buttons.find(b => b.type === 'COPY_CODE');
          }
          if (comp.button && comp.button.type === 'COPY_CODE') {
            return comp.button;
          }
          if (comp.button && Array.isArray(comp.button)) {
            return comp.button.find(b => b.type === 'COPY_CODE');
          }
          return null;
        };
        for (const comp of (t.components || [])) {
          if (comp.type === 'BUTTONS' || comp.type === 'BUTTON') {
            const btn = findCopyCode(comp);
            if (btn && btn.example && btn.example.length > 0) {
              copyCodeExample = btn.example[0] || '';
              break;
            }
          }
        }
        if (!copyCodeExample) {
          for (const comp of (t.components || [])) {
            const btn = findCopyCode(comp);
            if (btn && btn.example && btn.example.length > 0) {
              copyCodeExample = btn.example[0] || '';
              break;
            }
          }
        }
        const item = document.createElement('div');
        item.className = 'template-item';
        item.dataset.name = t.name;
        const statusClass = t.status === 'APPROVED' ? 'status-approved' : (t.status === 'REJECTED' ? 'status-rejected' : 'status-pending');
        item.innerHTML = `
          <div>
            <div class="template-item-name">${t.name}</div>
            <div class="hint">${t.language || ''}${bodyComp ? ' · ' + escapeHtml(bodyComp.text).slice(0, 60) : ''}${copyCodeExample ? ' · has Copy Code' : ''}</div>
          </div>
          <span class="template-item-status ${statusClass}">${(t.status || 'unknown').toLowerCase()}</span>
        `;
        item.addEventListener('click', () => {
          if (t.status !== 'APPROVED') {
            hint.textContent = `"${t.name}" is not approved yet.`;
            hint.className = 'hint is-error';
            return;
          }
          selectTemplate(t.name, t.language, bodyComp ? bodyComp.text : '', copyCodeExample);
        });
        list.appendChild(item);
      });
    } catch (e) {
      hint.textContent = e.message;
      hint.className = 'hint is-error';
    }
  });

  document.getElementById('templateForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const hint = document.getElementById('templateCreateHint');
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    hint.textContent = 'Submitting…';
    hint.className = 'hint';
    try {
      const res = await fetch('/api/templates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Failed');
      hint.textContent = 'Submitted – check "Use existing" in a few minutes.';
      hint.className = 'hint is-ok';
      e.target.reset();
    } catch (e2) {
      hint.textContent = e2.message;
      hint.className = 'hint is-error';
    }
  });

  document.getElementById('toStep2').addEventListener('click', () => goToStep(2));

  // ===== Upload (Step 2) =====
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('is-dragover'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
    if (e.dataTransfer.files.length) {
      fileInput.files = e.dataTransfer.files;
      handleFile(e.dataTransfer.files[0]);
    }
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files.length) handleFile(fileInput.files[0]);
  });

  async function handleFile(file) {
    const hint = document.getElementById('uploadHint');
    hint.textContent = `Reading ${file.name}…`;
    hint.className = 'hint';
    const fd = new FormData();
    fd.append('file', file);
    try {
      const res = await fetch('/api/upload', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      state.cacheId = data.cache_id;
      state.columns = data.columns;
      state.rowCount = data.row_count;
      state.validCount = data.valid_phone_count;
      state.phoneCol = data.phone_col_guess;
      state.nameColGuess = data.name_col_guess || null;
      state.nameCol = data.name_col_guess || null;
      state.preview = data.preview;
      hint.textContent = `Loaded ${data.row_count} rows.`;
      hint.className = 'hint is-ok';
      document.getElementById('uploadSummary').hidden = false;
      document.getElementById('statRows').textContent = data.row_count;
      document.getElementById('statValid').textContent = data.valid_phone_count;
      renderPreviewTable();
      document.getElementById('toStep3').disabled = false;
    } catch (e) {
      hint.textContent = e.message;
      hint.className = 'hint is-error';
    }
  }

  function renderPreviewTable() {
    const table = document.getElementById('previewTable');
    const cols = state.columns;
    let html = '<thead><tr>' + cols.map(c => `<th>${escapeHtml(c)}</th>`).join('') + '</tr></thead><tbody>';
    state.preview.slice(0, 5).forEach(row => {
      html += '<tr>' + cols.map(c => `<td>${escapeHtml(String(row[c] ?? ''))}</td>`).join('') + '</tr>';
    });
    html += '</tbody>';
    table.innerHTML = html;
  }

  document.getElementById('toStep3').addEventListener('click', () => goToStep(3));

  // ===== Match (Step 3) =====
  function renderMatchStep() {
    const phoneSelect = document.getElementById('phoneColSelect');
    phoneSelect.innerHTML = state.columns.map(c =>
      `<option value="${escapeHtml(c)}" ${c === state.phoneCol ? 'selected' : ''}>${escapeHtml(c)}</option>`
    ).join('');
    phoneSelect.onchange = () => { state.phoneCol = phoneSelect.value; updateMessagePreview(); };
    state.phoneCol = phoneSelect.value;

    const nameSelect = document.getElementById('nameColSelect');
    if (nameSelect) {
      nameSelect.innerHTML = '<option value="">-- Auto-detected / None --</option>' + state.columns.map(c =>
        `<option value="${escapeHtml(c)}" ${c === state.nameCol ? 'selected' : ''}>${escapeHtml(c)}</option>`
      ).join('');
      if (!state.nameCol && state.nameColGuess) {
        state.nameCol = state.nameColGuess;
      }
      if (state.nameCol) {
        nameSelect.value = state.nameCol;
      }
      nameSelect.onchange = () => { state.nameCol = nameSelect.value || null; };
    }

    const varCount = state.template ? state.template.varCount : 0;
    const container = document.getElementById('varMapRows');
    container.innerHTML = '';
    state.varColumns = state.varColumns.slice(0, varCount);
    for (let i = 0; i < varCount; i++) {
      const row = document.createElement('div');
      row.className = 'var-map-row';
      const options = state.columns.map(c =>
        `<option value="${escapeHtml(c)}" ${state.varColumns[i] === c ? 'selected' : ''}>${escapeHtml(c)}</option>`
      ).join('');
      row.innerHTML = `<span class="var-tag">{{${i + 1}}}</span><select data-idx="${i}">${options}</select>`;
      const select = row.querySelector('select');
      state.varColumns[i] = select.value;
      select.addEventListener('change', () => { state.varColumns[i] = select.value; updateMessagePreview(); });
      container.appendChild(row);
    }
    if (varCount === 0) {
      container.innerHTML = '<div class="hint">No variables.</div>';
    }
    renderButtonParamRow();
    updateMessagePreview();
  }

  function renderButtonParamRow() {
    let row = document.getElementById('buttonParamRow');
    if (!state.template || !state.template.hasCopyCode) {
      if (row) row.remove();
      return;
    }
    if (!row) {
      row = document.createElement('div');
      row.id = 'buttonParamRow';
      row.className = 'field field-wide';
      document.getElementById('varMapContainer').insertAdjacentElement('afterend', row);
    }
    const bp = state.buttonParam;
    const columnOptions = state.columns.map(c =>
      `<option value="${escapeHtml(c)}" ${bp.column === c ? 'selected' : ''}>${escapeHtml(c)}</option>`
    ).join('');
    row.innerHTML = `
      <span>Coupon code (Copy Code button)</span>
      <div class="var-map-row">
        <select id="buttonParamMode">
          <option value="fixed" ${bp.mode === 'fixed' ? 'selected' : ''}>Same for everyone</option>
          <option value="column" ${bp.mode === 'column' ? 'selected' : ''}>From a column</option>
        </select>
        <input type="text" id="buttonParamValue" placeholder="e.g. UK15DIS" value="${escapeHtml(bp.value || '')}"
               ${bp.mode !== 'fixed' ? 'hidden' : ''}>
        <select id="buttonParamColumn" ${bp.mode !== 'column' ? 'hidden' : ''}>${columnOptions}</select>
      </div>
      <small>Required by WhatsApp even if the code is always the same.</small>
    `;
    if (bp.mode === 'column' && !bp.column) state.buttonParam.column = state.columns[0] || null;

    const modeSelect = row.querySelector('#buttonParamMode');
    const valueInput = row.querySelector('#buttonParamValue');
    const columnSelect = row.querySelector('#buttonParamColumn');

    modeSelect.addEventListener('change', () => {
      state.buttonParam.mode = modeSelect.value;
      valueInput.hidden = modeSelect.value !== 'fixed';
      columnSelect.hidden = modeSelect.value !== 'column';
      if (modeSelect.value === 'column' && !state.buttonParam.column) {
        state.buttonParam.column = state.columns[0] || null;
        columnSelect.value = state.buttonParam.column;
      }
      updateMessagePreview();
    });
    valueInput.addEventListener('input', () => { state.buttonParam.value = valueInput.value; updateMessagePreview(); });
    columnSelect.addEventListener('change', () => { state.buttonParam.column = columnSelect.value; updateMessagePreview(); });
  }

  function updateMessagePreview() {
    const el = document.getElementById('messagePreview');
    if (!state.template || !state.preview.length) { el.textContent = '—'; return; }
    let text = state.template.bodyText || '';
    state.varColumns.forEach((col, i) => {
      const val = state.preview[0][col] ?? '';
      text = text.replace(new RegExp(`\\{\\{\\s*${i + 1}\\s*\\}\\}`, 'g'), String(val));
    });
    if (state.template.hasCopyCode) {
      const bp = state.buttonParam;
      const code = bp.mode === 'fixed' ? bp.value : (state.preview[0][bp.column] ?? '');
      text += `\n\n[Copy Code → ${code || '(empty)'}]`;
    }
    el.textContent = text;
  }

  document.getElementById('toStep4').addEventListener('click', () => goToStep(4));

  // ===== Send (Step 4) =====
  function renderSendSummary() {
    const el = document.getElementById('sendSummary');
    let buttonLine = '';
    if (state.template?.hasCopyCode) {
      const bp = state.buttonParam;
      buttonLine = bp.mode === 'fixed'
        ? `<br>Coupon code: <b>${escapeHtml(bp.value || '(empty)')}</b> (fixed)`
        : `<br>Coupon code: from column <b>${escapeHtml(bp.column || '—')}</b> (per recipient)`;
    }
    el.innerHTML = `
      Template: <b>${escapeHtml(state.template?.name || '—')}</b><br>
      Recipients: <b>${state.validCount}</b> of ${state.rowCount} valid<br>
      Phone column: <b>${escapeHtml(state.phoneCol || '—')}</b><br>
      Name column: <b>${escapeHtml(state.nameCol || 'None')}</b>${buttonLine}
    `;
  }

  let pollTimer = null;
  let currentJobId = null;

  document.getElementById('startSend').addEventListener('click', async () => {
    const btn = document.getElementById('startSend');
    btn.disabled = true;
    btn.textContent = 'Starting…';
    document.getElementById('postSendActions').hidden = true;
    try {
      const res = await fetch('/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cache_id: state.cacheId,
          phone_col: state.phoneCol,
          name_col: state.nameCol || null,
          template_name: state.template.name,
          language: state.template.language,
          var_columns: state.varColumns,
          button_param: state.template.hasCopyCode ? state.buttonParam : null,
          body_text: state.template.bodyText || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to start');
      document.getElementById('progressBlock').hidden = false;
      document.getElementById('sendLog').innerHTML = '';
      document.getElementById('progSent').textContent = '0';
      document.getElementById('progFailed').textContent = '0';
      document.getElementById('progTotal').textContent = data.total;
      document.getElementById('progressFill').style.width = '0%';
      pollJob(data.job_id);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = 'Send broadcast';
      alert(e.message);
    }
  });

  let stepping = false;

  function pollJob(jobId, { resumed = false } = {}) {
    currentJobId = jobId;
    const logEl = document.getElementById('sendLog');
    if (!resumed) logEl.innerHTML = '';

    async function tick() {
      if (stepping) return;
      stepping = true;
      try {
        const res = await fetch(`/api/send/${jobId}/step`, { method: 'POST' });
        const job = await res.json();
        if (!res.ok) { clearInterval(pollTimer); alert(job.error || 'Send failed'); return; }

        document.getElementById('progSent').textContent = job.sent;
        document.getElementById('progFailed').textContent = job.failed;
        document.getElementById('progTotal').textContent = job.total;
        const pct = job.total ? Math.round((job.processed / job.total) * 100) : 0;
        document.getElementById('progressFill').style.width = pct + '%';

        job.log.forEach(entry => {
          const row = document.createElement('div');
          row.className = 'log-row is-' + entry.status;
          row.innerHTML = `<span class="log-time">${entry.time}</span><span class="log-phone">${escapeHtml(entry.phone)}</span><span class="log-detail">${escapeHtml(entry.detail)}</span>`;
          logEl.appendChild(row);
        });
        if (job.log.length) logEl.scrollTop = logEl.scrollHeight;

        if (job.status === 'done') {
          clearInterval(pollTimer);
          const btn = document.getElementById('startSend');
          btn.textContent = 'Done';
          document.getElementById('postSendActions').hidden = false;
          document.getElementById('retryFailedBtn').hidden = job.failed === 0;
        }
      } finally {
        stepping = false;
      }
    }
    tick();
    pollTimer = setInterval(tick, 900);
  }

  async function resumeJob(jobId, total) {
    goToStep(4);
    document.getElementById('progressBlock').hidden = false;
    document.getElementById('postSendActions').hidden = true;
    document.getElementById('progTotal').textContent = total;
    document.getElementById('startSend').textContent = 'Sending…';
    try {
      const res = await fetch(`/api/status/${jobId}`);
      const job = await res.json();
      if (res.ok) {
        document.getElementById('progSent').textContent = job.sent;
        document.getElementById('progFailed').textContent = job.failed;
        const pct = job.total ? Math.round((job.processed / job.total) * 100) : 0;
        document.getElementById('progressFill').style.width = pct + '%';
        const logEl = document.getElementById('sendLog');
        logEl.innerHTML = '';
        job.log.forEach(entry => {
          const row = document.createElement('div');
          row.className = 'log-row is-' + entry.status;
          row.innerHTML = `<span class="log-time">${entry.time}</span><span class="log-phone">${escapeHtml(entry.phone)}</span><span class="log-detail">${escapeHtml(entry.detail)}</span>`;
          logEl.appendChild(row);
        });
        logEl.scrollTop = logEl.scrollHeight;
      }
    } catch (e) { /* ignore */ }
    pollJob(jobId, { resumed: true });
  }

  document.getElementById('exportLogBtn').addEventListener('click', () => {
    if (!currentJobId) return;
    window.location.href = `/api/campaigns/${currentJobId}/export`;
  });

  document.getElementById('retryFailedBtn').addEventListener('click', async () => {
    if (!currentJobId) return;
    const btn = document.getElementById('retryFailedBtn');
    btn.disabled = true;
    btn.textContent = 'Retrying…';
    try {
      const res = await fetch(`/api/campaigns/${currentJobId}/retry`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Retry failed');
      document.getElementById('sendLog').innerHTML = '';
      document.getElementById('progSent').textContent = '0';
      document.getElementById('progFailed').textContent = '0';
      document.getElementById('progTotal').textContent = data.total;
      document.getElementById('progressFill').style.width = '0%';
      document.getElementById('postSendActions').hidden = true;
      document.getElementById('startSend').textContent = 'Sending…';
      pollJob(data.job_id);
    } catch (e) {
      alert(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Retry failed';
    }
  });

  // ===== Campaign history (Step 6) =====
  async function loadCampaignHistory() {
    const container = document.getElementById('campaignHistoryList');
    container.innerHTML = '<div class="hint">Loading…</div>';
    try {
      const res = await fetch('/api/campaigns');
      const campaigns = await res.json();
      if (!res.ok) throw new Error(campaigns.error || 'Failed');
      if (campaigns.length === 0) {
        container.innerHTML = '<div class="hint">No campaigns.</div>';
        return;
      }
      let html = '<table class="campaign-table"><thead><tr><th>Date</th><th>Template</th><th>Sent</th><th>Failed</th><th>Total</th><th>Status</th><th></th></tr></thead><tbody>';
      campaigns.forEach(c => {
        const date = c.created_at ? new Date(c.created_at).toLocaleString() : '—';
        html += `
          <tr>
            <td>${date}</td>
            <td class="mono">${escapeHtml(c.template_name || '')}</td>
            <td>${c.sent}</td>
            <td>${c.failed}</td>
            <td>${c.total}</td>
            <td>${escapeHtml(c.status)}</td>
            <td class="campaign-actions">
              ${c.status === 'running' ? `<button class="btn btn-small" data-resume="${c.job_id}" data-total="${c.total}">Resume</button>` : ''}
              <button class="btn btn-small" data-export="${c.job_id}">Export</button>
              ${c.failed > 0 ? `<button class="btn btn-small" data-retry="${c.job_id}">Retry</button>` : ''}
            </td>
          </tr>`;
      });
      html += '</tbody></table>';
      container.innerHTML = html;

      container.querySelectorAll('[data-resume]').forEach(btn => {
        btn.addEventListener('click', () => {
          resumeJob(btn.dataset.resume, btn.dataset.total);
        });
      });
      container.querySelectorAll('[data-export]').forEach(btn => {
        btn.addEventListener('click', () => {
          window.location.href = `/api/campaigns/${btn.dataset.export}/export`;
        });
      });
      container.querySelectorAll('[data-retry]').forEach(btn => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.textContent = 'Retrying…';
          try {
            const res = await fetch(`/api/campaigns/${btn.dataset.retry}/retry`, { method: 'POST' });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Retry failed');
            goToStep(4);
            document.getElementById('progressBlock').hidden = false;
            document.getElementById('postSendActions').hidden = true;
            document.getElementById('sendLog').innerHTML = '';
            document.getElementById('progSent').textContent = '0';
            document.getElementById('progFailed').textContent = '0';
            document.getElementById('progTotal').textContent = data.total;
            document.getElementById('progressFill').style.width = '0%';
            document.getElementById('startSend').textContent = 'Sending…';
            pollJob(data.job_id);
          } catch (e) {
            alert(e.message);
            btn.disabled = false;
            btn.textContent = 'Retry';
          }
        });
      });
    } catch (e) {
      container.innerHTML = `<div class="hint is-error">${escapeHtml(e.message)}</div>`;
    }
  }

  // ===== CHAT (Step 5) =====
  async function loadContacts() {
    const container = document.getElementById('contactList');
    try {
      const res = await fetch('/api/contacts');
      const contacts = await res.json();
      if (!res.ok) throw new Error(contacts.error || 'Failed');
      allContacts = contacts;
      allContacts.sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));
      renderContactList();
    } catch (e) {
      container.innerHTML = `<div class="hint is-error">${escapeHtml(e.message)}</div>`;
    }
  }

  function isContactReplied(c) {
    return Number(c.incoming_count || 0) > 0;
  }

  function isContactNeedsReply(c) {
    if (Number(c.incoming_count || 0) === 0) return false;
    // If client sent an incoming message after the last handled time, it needs reply
    if (c.last_incoming_at && c.handled_at) {
      return new Date(c.last_incoming_at) > new Date(c.handled_at);
    }
    // If never handled by an agent
    if (!c.handled_at && !c.last_agent_name) return true;
    // If last message in the thread is incoming
    if (c.last_direction === 'incoming') return true;
    return false;
  }

  function isContactHandled(c) {
    return Number(c.incoming_count || 0) > 0 && !isContactNeedsReply(c);
  }

  function renderContactList() {
    const container = document.getElementById('contactList');
    allContacts.sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));

    const needsReplyCount = allContacts.filter(isContactNeedsReply).length;
    const handledCount = allContacts.filter(isContactHandled).length;
    const allCount = allContacts.length;

    try {
      const setBadge = (id, count) => {
        const el = document.getElementById(id);
        if (el) {
          el.textContent = count;
          el.hidden = count === 0;
        }
      };

      setBadge('needsReplyFilterCount', needsReplyCount);
      setBadge('handledFilterCount', handledCount);
      setBadge('allFilterCount', allCount);

      // Hidden fallbacks for any cached scripts
      const repliedEl = document.getElementById('repliedFilterCount');
      if (repliedEl) repliedEl.hidden = true;
      const unreadEl = document.getElementById('unreadFilterCount');
      if (unreadEl) unreadEl.hidden = true;
    } catch (badgeErr) {
      console.warn('Filter badge update error:', badgeErr);
    }

    let list = allContacts;
    if (contactFilter === 'needs_reply') {
      list = allContacts.filter(isContactNeedsReply);
    } else if (contactFilter === 'handled') {
      list = allContacts.filter(isContactHandled);
    } else {
      list = allContacts;
    }

    if (list.length === 0) {
      let emptyMsg = 'No contacts found.';
      if (contactFilter === 'needs_reply') {
        emptyMsg = '🎉 All caught up!<br><span style="font-size:12px;opacity:0.75">No clients waiting for a reply right now.</span>';
      } else if (contactFilter === 'handled') {
        emptyMsg = 'No handled conversations yet.<br><span style="font-size:12px;opacity:0.75">Click "Open WA" or "Mark Handled" to move a conversation here.</span>';
      }
      container.innerHTML = `<div class="hint" style="padding:28px 16px;text-align:center;">${emptyMsg}</div>`;
      return;
    }

    let html = '';
    list.forEach(c => {
      const hasName = c.name && c.name.trim() !== '' && c.name !== c.phone;
      const displayName = hasName ? c.name : c.phone;
      const color = stringToColor(displayName);
      const initials = getInitials(displayName);
      const isUnread = c.unread > 0;
      const unreadBadge = isUnread ? `<span class="unread-badge">${c.unread > 99 ? '99+' : c.unread}</span>` : '';
      const timeLabel = formatContactTime(c.last_message_at);

      let nameAndPhoneHtml = '';
      if (hasName) {
        nameAndPhoneHtml = `
          <div class="contact-name-stack">
            <div class="contact-real-name">${escapeHtml(c.name)}</div>
            <div class="contact-phone-sub">${escapeHtml(c.phone)}</div>
          </div>
        `;
      } else {
        nameAndPhoneHtml = `
          <div class="contact-name-stack">
            <div class="contact-real-name">${escapeHtml(c.phone)}</div>
          </div>
        `;
      }

      let statusBadge = '';
      if (isContactNeedsReply(c)) {
        statusBadge = `<div class="contact-status-tag tag-needs-reply">⚡ Needs Reply</div>`;
      } else if (isContactHandled(c)) {
        const agent = escapeHtml(c.last_agent_name || 'Team');
        const appIcon = (c.handled_app && c.handled_app.includes('Business')) ? '💼' : '💬';
        statusBadge = `<div class="contact-status-tag tag-handled">${appIcon} Handled by <strong>${agent}</strong></div>`;
      }

      html += `
        <div class="contact-item${isUnread ? ' is-unread' : ''}${c.phone === currentContact ? ' selected' : ''}" data-phone="${escapeHtml(c.phone)}" data-name="${escapeHtml(displayName)}">
          <div class="contact-avatar" style="background: ${color};">${initials}</div>
          <div class="contact-info">
            <div class="contact-info-row">
              ${nameAndPhoneHtml}
              <div class="contact-time">${timeLabel}</div>
            </div>
            ${statusBadge}
            <div class="contact-preview-row">
              <div class="contact-preview">${contactPreviewHtml(c)}</div>
              ${unreadBadge}
            </div>
          </div>
        </div>
      `;
    });
    container.innerHTML = html;
    container.querySelectorAll('.contact-item').forEach(el => {
      el.addEventListener('click', () => {
        openConversation(el.dataset.phone, el.dataset.name);
      });
    });
  }

  document.getElementById('chatFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('.chat-filter-tab');
    if (!btn) return;
    contactFilter = btn.dataset.filter;
    document.querySelectorAll('.chat-filter-tab').forEach(t => t.classList.toggle('is-active', t === btn));
    renderContactList();
  });

  document.getElementById('chatBackBtn').addEventListener('click', () => {
    document.getElementById('chatContainer').classList.remove('conv-open');
    if (chatPollTimer) { clearInterval(chatPollTimer); chatPollTimer = null; }
    currentContact = null;
    document.querySelectorAll('.contact-item').forEach(el => el.classList.remove('selected'));
    const actionsEl = document.getElementById('chatHeaderActions');
    if (actionsEl) actionsEl.style.display = 'none';
    loadContacts();
  });

  async function openConversation(phone, name) {
    const isNewContact = currentContact !== phone;
    currentContact = phone;
    document.getElementById('chatContainer').classList.add('conv-open');
    document.querySelectorAll('.contact-item').forEach(el => el.classList.remove('selected'));
    const selectedEl = document.querySelector(`.contact-item[data-phone="${phone}"]`);
    if (selectedEl) selectedEl.classList.add('selected');

    const match = allContacts.find(c => c.phone === phone);
    const hasName = match && match.name && match.name.trim() !== '' && match.name !== phone;
    const displayName = hasName ? match.name : (name || phone);
    const color = stringToColor(displayName);
    const initials = getInitials(displayName);

    document.getElementById('chatName').textContent = displayName;
    let statusText = '';
    if (hasName) {
      statusText = phone;
      if (match && match.last_agent_name) {
        const appIcon = (match.handled_app && match.handled_app.includes('Business')) ? '💼' : '💬';
        statusText += ` • ${appIcon} Handled by ${match.last_agent_name}`;
      }
    } else {
      if (match && match.last_agent_name) {
        const appIcon = (match.handled_app && match.handled_app.includes('Business')) ? '💼' : '💬';
        statusText = `${appIcon} Handled by ${match.last_agent_name}`;
      } else {
        statusText = 'Customer';
      }
    }
    document.getElementById('chatStatus').textContent = statusText;

    const badgeEl = document.getElementById('chatLeadBadge');
    if (badgeEl) {
      if (match && isContactNeedsReply(match)) {
        badgeEl.className = 'chat-lead-badge badge-needs-reply';
        badgeEl.textContent = '⚡ Needs Reply';
        badgeEl.style.display = 'inline-block';
      } else if (match && isContactHandled(match)) {
        badgeEl.className = 'chat-lead-badge badge-handled';
        badgeEl.textContent = `✓ Handled by ${escapeHtml(match.last_agent_name || 'Team')}`;
        badgeEl.style.display = 'inline-block';
      } else {
        badgeEl.style.display = 'none';
      }
    }

    const toggleHandledBtn = document.getElementById('toggleHandledBtn');
    if (toggleHandledBtn) {
      if (match && isContactHandled(match)) {
        toggleHandledBtn.textContent = '↩ Mark Need Reply';
        toggleHandledBtn.className = 'btn-toggle-handled is-reopen';
        toggleHandledBtn.title = 'Reopen conversation (move back to Need to Reply)';
        toggleHandledBtn.style.display = 'inline-flex';
      } else if (match && isContactNeedsReply(match)) {
        toggleHandledBtn.textContent = '✓ Mark Handled';
        toggleHandledBtn.className = 'btn-toggle-handled';
        toggleHandledBtn.title = 'Mark conversation as handled without opening WhatsApp';
        toggleHandledBtn.style.display = 'inline-flex';
      } else {
        toggleHandledBtn.style.display = 'none';
      }
    }

    const actionsEl = document.getElementById('chatHeaderActions');
    if (actionsEl) actionsEl.style.display = 'block';
    const avatarEl = document.getElementById('chatAvatar');
    if (avatarEl) {
      avatarEl.textContent = initials;
      avatarEl.style.background = color;
    }

    const replyArea = document.getElementById('replyArea');
    if (replyArea) replyArea.hidden = false;
    replyingTo = null;
    const replyQuote = document.getElementById('replyQuote');
    if (replyQuote) replyQuote.hidden = true;

    if (chatPollTimer) clearInterval(chatPollTimer);

    if (isNewContact) {
      // Without this, messagesContainer still has the previous contact's
      // bubbles in it and displayedMessageIds still has their ids. The new
      // contact's whole history then looks "new" (none of its ids were seen
      // before), so it gets appended *underneath* the old messages instead
      // of replacing them (the "chats merging" bug), and every one of those
      // incoming messages fires a notification (the "notification on every
      // click" bug) even though they're old, already-read history.
      displayedMessageIds.clear();
      chatMessages = [];
      document.getElementById('messagesContainer').innerHTML = '';
    }

    await refreshMessages(phone);
    await loadTemplatesForReply();
    await loadContacts(); // refresh so the unread badge clears for this contact
    chatPollTimer = setInterval(() => refreshMessages(phone), 1500);
    try {
      if ('Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission();
      }
    } catch (err) {
      console.warn('Notification permission request failed (non-fatal):', err);
    }
  }

  // Some mobile/PWA contexts (Android Chrome running as an installed app) throw
  // "Illegal constructor" on `new Notification()` and require going through the
  // service worker instead. This never throws — a failed notification should
  // never be allowed to take down the chat UI.
  async function notifyUser(title, body) {
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      const opts = { body, icon: '/icons/icon-192.png' };
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) {
          await reg.showNotification(title, opts);
          return;
        }
      }
      new Notification(title, opts);
    } catch (err) {
      console.warn('Notification failed (non-fatal):', err);
    }
  }

  async function refreshMessages(phone) {
    let msgs;
    try {
      const res = await fetch(`/api/messages/${phone}`);
      msgs = await res.json();
      if (!res.ok) throw new Error(msgs.error || 'Failed');
    } catch (e) {
      document.getElementById('messagesContainer').innerHTML = `<div class="hint is-error">${escapeHtml(e.message)}</div>`;
      return;
    }
    msgs = msgs.filter(m => m.media_type !== 'personal_reply');
    chatMessages = msgs;
    try {
      updateMessagesIncremental(msgs);
    } catch (err) {
      // A rendering glitch should never wipe out messages that already loaded fine.
      console.error('Failed to render new messages (non-fatal):', err);
    }
  }

  function updateMessagesIncremental(newMsgs) {
    const container = document.getElementById('messagesContainer');
    if (!container.children.length || newMsgs.length === 0) {
      renderMessagesFull(newMsgs);
      return;
    }

    const currentIds = new Set(displayedMessageIds);
    const newIds = new Set(newMsgs.map(m => m.id));

    const newMessages = newMsgs.filter(m => !currentIds.has(m.id));
    const existingMessages = newMsgs.filter(m => currentIds.has(m.id));

    existingMessages.forEach(msg => {
      const msgEl = container.querySelector(`[data-msg-id="${msg.id}"]`);
      if (msgEl) {
        const statusEl = msgEl.querySelector('.msg-status');
        if (statusEl && msg.status) {
          statusEl.className = `msg-status msg-status-${escapeHtml(msg.status)}`;
          statusEl.textContent = msg.status === 'sent' ? '✓' : msg.status === 'delivered' ? '✓✓' : msg.status === 'read' ? '✓✓' : '';
          if (msg.status === 'read') statusEl.style.color = '#53BDEB';
        }
      }
    });

    if (newMessages.length > 0) {
      newMessages.forEach(msg => {
        const day = new Date(msg.timestamp).toDateString();
        const lastMsgEl = [...container.children].reverse().find(el => el.classList.contains('message'));
        const lastDay = lastMsgEl ? new Date(newMsgs.find(m => String(m.id) === lastMsgEl.dataset.msgId)?.timestamp || 0).toDateString() : null;
        if (day !== lastDay) {
          const divider = document.createElement('div');
          divider.className = 'day-divider';
          divider.textContent = formatDayDivider(msg.timestamp);
          container.appendChild(divider);
        }
        const el = createMessageElement(msg);
        container.appendChild(el);
        displayedMessageIds.add(msg.id);
      });
      container.scrollTop = container.scrollHeight;
      if (newMessages.some(m => m.direction === 'incoming')) {
        const contactName = document.getElementById('chatName').textContent || 'Unknown';
        notifyUser(`📩 ${contactName}`, newMessages.find(m => m.direction === 'incoming')?.content || 'New message');
      }
    }
  }

  function renderMessagesFull(msgs) {
    const container = document.getElementById('messagesContainer');
    container.innerHTML = '';
    displayedMessageIds.clear();
    if (msgs.length === 0) {
      container.innerHTML = '<div class="hint">No messages yet.</div>';
      return;
    }
    let lastDay = null;
    msgs.forEach(msg => {
      const day = new Date(msg.timestamp).toDateString();
      if (day !== lastDay) {
        const divider = document.createElement('div');
        divider.className = 'day-divider';
        divider.textContent = formatDayDivider(msg.timestamp);
        container.appendChild(divider);
        lastDay = day;
      }
      const el = createMessageElement(msg);
      container.appendChild(el);
      displayedMessageIds.add(msg.id);
    });
    container.scrollTop = container.scrollHeight;
  }

  function createMessageElement(msg) {
    const div = document.createElement('div');
    div.className = `message ${msg.direction === 'incoming' ? 'msg-incoming' : 'msg-outgoing'}`;
    if (msg.media_type === 'personal_reply') {
      div.classList.add('msg-personal-reply');
    }
    div.dataset.msgId = msg.id;

    if (msg.template_name) {
      const tplBadge = document.createElement('div');
      tplBadge.className = 'msg-broadcast-pill';
      tplBadge.innerHTML = `📢 <strong>Broadcast:</strong> ${escapeHtml(msg.template_name)}`;
      div.appendChild(tplBadge);
    }

    if (msg.reply_content) {
      const quote = document.createElement('div');
      quote.className = 'msg-reply-quote';
      quote.textContent = `↩ ${msg.reply_content}`;
      div.appendChild(quote);
    }

    const content = document.createElement('div');
    content.className = 'msg-content';
    if (msg.media_type === 'personal_reply') {
      content.innerHTML = `<span class="personal-reply-icon">📱</span> ${escapeHtml(msg.content)}`;
    } else if (msg.media_type && msg.media_id) {
      if (msg.media_type === 'image') {
        const img = document.createElement('img');
        img.src = `https://graph.facebook.com/${GRAPH_VERSION}/${msg.media_id}/`;
        img.style.maxWidth = '200px';
        img.style.borderRadius = '4px';
        img.style.maxHeight = '200px';
        img.style.objectFit = 'cover';
        content.appendChild(img);
      } else {
        content.textContent = `📎 ${msg.content || 'Document'}`;
      }
    } else {
      content.textContent = msg.content;
    }
    div.appendChild(content);

    const time = document.createElement('div');
    time.className = 'msg-time';

    if (msg.direction === 'outgoing' && msg.agent_name) {
      const agentTag = document.createElement('span');
      agentTag.className = 'msg-agent-tag';
      agentTag.textContent = `Replied by ${msg.agent_name}`;
      time.appendChild(agentTag);
    }

    const timeSpan = document.createElement('span');
    timeSpan.className = 'msg-time-text';
    timeSpan.textContent = new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    time.appendChild(timeSpan);

    if (msg.direction === 'outgoing' && msg.status && msg.media_type !== 'personal_reply') {
      const status = document.createElement('span');
      status.className = `msg-status msg-status-${escapeHtml(msg.status)}`;
      status.textContent = msg.status === 'sent' ? '✓' : msg.status === 'delivered' ? '✓✓' : msg.status === 'read' ? '✓✓' : '';
      if (msg.status === 'read') status.style.color = '#53BDEB';
      time.appendChild(status);
    }

    div.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showMessageActions(msg.id, msg.phone, msg.content, msg.media_type);
    });

    return div;
  }

  // ===== Message Actions =====
  function showMessageActions(msgId, phone, content, mediaType) {
    const actions = [
      { label: 'Reply', action: () => setReplyTo(msgId, content, mediaType) },
      { label: 'Forward', action: () => forwardMessage(msgId) },
      { label: 'Delete for me', action: () => deleteMessage(msgId, false) },
      { label: 'Delete for everyone', action: () => deleteMessage(msgId, true) },
    ];
    const modal = document.createElement('div');
    modal.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.4);display:flex;align-items:center;justify-content:center;z-index:999;';
    const menu = document.createElement('div');
    menu.style.cssText = 'background:white;border-radius:8px;padding:8px;min-width:150px;box-shadow:0 4px 12px rgba(0,0,0,0.15);';
    actions.forEach(a => {
      const btn = document.createElement('button');
      btn.textContent = a.label;
      btn.style.cssText = 'display:block;width:100%;padding:8px 16px;border:none;background:none;text-align:left;cursor:pointer;font-size:14px;';
      btn.addEventListener('click', () => {
        document.body.removeChild(modal);
        a.action();
      });
      menu.appendChild(btn);
    });
    modal.appendChild(menu);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) document.body.removeChild(modal);
    });
    document.body.appendChild(modal);
  }

  function setReplyTo(msgId, content, mediaType) {
    replyingTo = msgId;
    const rq = document.getElementById('replyQuote');
    if (rq) rq.hidden = false;
    let preview = content || '';
    if (mediaType && mediaType !== 'text') {
      const icons = { image: '📷 Photo', document: '📎 Document', audio: '🎤 Audio', video: '🎥 Video' };
      preview = icons[mediaType] || `📎 ${mediaType}`;
    }
    preview = (preview || '').slice(0, 80);
    const rqText = document.getElementById('replyQuoteText');
    if (rqText) rqText.textContent = preview || 'Replying to message';
    const rInput = document.getElementById('replyInput');
    if (rInput) rInput.focus();
  }

  const closeReplyQuoteBtn = document.getElementById('closeReplyQuote');
  if (closeReplyQuoteBtn) {
    closeReplyQuoteBtn.addEventListener('click', () => {
      replyingTo = null;
      const rq = document.getElementById('replyQuote');
      if (rq) rq.hidden = true;
    });
  }

  async function forwardMessage(msgId) {
    const target = prompt('Enter phone number to forward to:');
    if (!target) return;
    try {
      const res = await fetch(`/api/messages/${msgId}/forward`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_phone: normalizePhone(target) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Forward failed');
      alert('Message forwarded!');
    } catch (e) {
      alert(e.message);
    }
  }

  async function deleteMessage(msgId, forEveryone) {
    if (!confirm(`Delete this message ${forEveryone ? 'for everyone' : 'for me'}?`)) return;
    try {
      const res = await fetch(`/api/messages/${msgId}/delete`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delete_for_everyone: forEveryone, phone: currentContact }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Delete failed');
      const el = document.querySelector(`[data-msg-id="${msgId}"]`);
      if (el) el.remove();
      displayedMessageIds.delete(msgId);
    } catch (e) {
      alert(e.message);
    }
  }

  // ===== Send message =====
  document.getElementById('sendReplyBtn').addEventListener('click', async () => {
    const phone = currentContact;
    if (!phone) {
      alert('Select a contact first.');
      return;
    }

    if (!activeAgent) {
      const prompted = prompt('Please select or enter your name (e.g. Amit, Kiran) for team tracking:');
      if (prompted && prompted.trim()) {
        activeAgent = prompted.trim();
        localStorage.setItem('netpack_active_agent', activeAgent);
        fetch('/api/team', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: activeAgent }),
        }).then(() => loadTeamMembers());
      }
    }

    if (currentReplyMode === 'template') {
      await sendTemplateReply(phone);
      return;
    }

    const input = document.getElementById('replyInput');
    const content = input.value.trim();
    const fileInput = document.getElementById('fileInputChat');
    const file = fileInput.files[0];

    if (!content && !file) {
      alert('Enter a message or select a file.');
      return;
    }

    const tempId = Date.now();
    const optimisticMsg = {
      id: tempId,
      phone: phone,
      direction: 'outgoing',
      content: content || (file ? '[File]' : ''),
      timestamp: new Date().toISOString(),
      status: 'sent',
      reply_to_id: replyingTo || null,
      agent_name: activeAgent || null,
    };
    const container = document.getElementById('messagesContainer');
    const el = createMessageElement(optimisticMsg);
    container.appendChild(el);
    displayedMessageIds.add(tempId);
    container.scrollTop = container.scrollHeight;
    input.value = '';
    fileInput.value = '';
    if (replyingTo) {
      replyingTo = null;
      const rq = document.getElementById('replyQuote');
      if (rq) rq.hidden = true;
    }

    try {
      let media_id = null;
      let media_type = null;
      if (file) {
        const formData = new FormData();
        formData.append('file', file);
        const uploadRes = await fetch('/api/media/upload', { method: 'POST', body: formData });
        const uploadData = await uploadRes.json();
        if (!uploadRes.ok) throw new Error(uploadData.error || 'Upload failed');
        media_id = uploadData.media_id;
        media_type = file.type.startsWith('image/') ? 'image' : 'document';
      }

      const payload = {
        phone: phone,
        type: 'freeform',
        content: content,
        reply_to_id: optimisticMsg.reply_to_id,
        media_id: media_id,
        media_type: media_type,
        agent_name: activeAgent || null,
      };
      const res = await fetch('/api/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Send failed');

      if (data.message) {
        const realMsg = data.message;
        const el2 = container.querySelector(`[data-msg-id="${tempId}"]`);
        if (el2) {
          el2.dataset.msgId = realMsg.id;
          displayedMessageIds.delete(tempId);
          displayedMessageIds.add(realMsg.id);
          const statusEl = el2.querySelector('.msg-status');
          if (statusEl) {
            statusEl.className = 'msg-status msg-status-sent';
            statusEl.textContent = '✓';
          }
        }
      }

      const c = allContacts.find(x => x.phone === phone);
      if (c) {
        c.last_message_at = (data.message && data.message.timestamp) || new Date().toISOString();
        c.last_content = content || (file ? '[File]' : '');
        c.last_direction = 'outgoing';
        c.last_status = 'sent';
        c.last_agent_name = activeAgent || null;
        c.handled_at = new Date().toISOString();
      }
      allContacts.sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));
      renderContactList();
    } catch (e) {
      alert(e.message);
      const el2 = container.querySelector(`[data-msg-id="${tempId}"]`);
      if (el2) el2.remove();
      displayedMessageIds.delete(tempId);
    }
  });

  document.getElementById('attachBtn').addEventListener('click', () => {
    document.getElementById('fileInputChat').click();
  });

  // Sending a template reply was previously broken: this branch never
  // existed, so clicking Send while "Template" mode was active silently
  // fell through to the freeform path above and tried to send whatever
  // (usually nothing) was typed in the plain text box. This builds and
  // sends the actual template payload the backend already supports.
  async function sendTemplateReply(phone) {
    const t = selectedReplyTemplate;
    if (!t) {
      alert('Select a template first.');
      return;
    }
    const varInputs = Array.from(document.querySelectorAll('#templateVarsContainer .reply-var-input'));
    const variables = varInputs.map(i => i.value.trim());
    if (variables.some(v => !v)) {
      alert('Fill in all template variables.');
      return;
    }

    const rendered = variables.length
      ? t.bodyText.replace(/\{\{(\d+)\}\}/g, (m, n) => variables[parseInt(n, 10) - 1] ?? m)
      : t.bodyText;

    const tempId = Date.now();
    const optimisticMsg = {
      id: tempId,
      phone: phone,
      direction: 'outgoing',
      content: rendered,
      timestamp: new Date().toISOString(),
      status: 'sent',
      agent_name: activeAgent || null,
    };
    const container = document.getElementById('messagesContainer');
    const el = createMessageElement(optimisticMsg);
    container.appendChild(el);
    displayedMessageIds.add(tempId);
    container.scrollTop = container.scrollHeight;

    try {
      const payload = {
        phone: phone,
        type: 'template',
        template_name: t.name,
        language: t.language,
        variables: variables,
        agent_name: activeAgent || null,
      };
      const res = await fetch('/api/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Send failed');

      if (data.message) {
        const realMsg = data.message;
        const el2 = container.querySelector(`[data-msg-id="${tempId}"]`);
        if (el2) {
          el2.dataset.msgId = realMsg.id;
          displayedMessageIds.delete(tempId);
          displayedMessageIds.add(realMsg.id);
          const statusEl = el2.querySelector('.msg-status');
          if (statusEl) {
            statusEl.className = 'msg-status msg-status-sent';
            statusEl.textContent = '✓';
          }
        }
      }
      clearReplyTemplate();
      document.querySelector('.reply-mode-switch .reply-mode-btn[data-type="freeform"]').click();

      const c = allContacts.find(x => x.phone === phone);
      if (c) {
        c.last_message_at = (data.message && data.message.timestamp) || new Date().toISOString();
        c.last_content = rendered;
        c.last_direction = 'outgoing';
        c.last_status = 'sent';
        c.last_agent_name = activeAgent || null;
        c.handled_at = new Date().toISOString();
      }
      allContacts.sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));
      renderContactList();
    } catch (e) {
      alert(e.message);
      const el2 = container.querySelector(`[data-msg-id="${tempId}"]`);
      if (el2) el2.remove();
      displayedMessageIds.delete(tempId);
    }
  }

  // ===== Templates for reply =====
  async function loadTemplatesForReply() {
    try {
      const res = await fetch('/api/templates');
      const data = await res.json();
      if (!res.ok) throw new Error('Failed');
      replyTemplates = (data.data || [])
        .filter(t => t.status === 'APPROVED')
        .map(t => {
          const bodyComp = (t.components || []).find(c => c.type === 'BODY');
          const bodyText = bodyComp ? bodyComp.text : '';
          return { name: t.name, language: t.language, bodyText, varCount: countVars(bodyText) };
        });
      renderTemplateDropdown(replyTemplates);
    } catch (e) {
      console.error(e);
    }
  }

  // Searchable template picker — a plain <select> doesn't scale once there
  // are more than a handful of templates, so this renders a filterable
  // dropdown list instead, matching the app's search UI elsewhere.
  function renderTemplateDropdown(list) {
    const dropdown = document.getElementById('templateDropdown');
    if (!list.length) {
      dropdown.innerHTML = '<div class="template-dropdown-empty">No templates found</div>';
      return;
    }
    dropdown.innerHTML = list.map(t => `
      <div class="template-dropdown-item" data-name="${escapeHtml(t.name)}">
        <span class="template-dropdown-name">${escapeHtml(t.name)}</span>
        <span class="template-dropdown-meta">${t.varCount} var${t.varCount === 1 ? '' : 's'}</span>
      </div>
    `).join('');
    dropdown.querySelectorAll('.template-dropdown-item').forEach(item => {
      // mousedown (not click) fires before the search input's blur handler,
      // so the selection registers before the dropdown gets hidden by blur.
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selectReplyTemplate(item.dataset.name);
      });
    });
  }

  function selectReplyTemplate(name) {
    const t = replyTemplates.find(x => x.name === name);
    if (!t) return;
    selectedReplyTemplate = t;
    const sInput = document.getElementById('templateSearchInput');
    if (sInput) sInput.value = t.name;
    const clrBtn = document.getElementById('templateClearBtn');
    if (clrBtn) clrBtn.hidden = false;
    const drop = document.getElementById('templateDropdown');
    if (drop) drop.hidden = true;
    renderReplyVarInputs();
  }

  function clearReplyTemplate() {
    selectedReplyTemplate = null;
    const searchInput = document.getElementById('templateSearchInput');
    if (searchInput) searchInput.value = '';
    const clrBtn = document.getElementById('templateClearBtn');
    if (clrBtn) clrBtn.hidden = true;
    const vCont = document.getElementById('templateVarsContainer');
    if (vCont) vCont.innerHTML = '';
  }

  function renderReplyVarInputs() {
    const container = document.getElementById('templateVarsContainer');
    if (!container) return;
    const t = selectedReplyTemplate;
    container.innerHTML = '';
    if (!t || t.varCount === 0) {
      if (t) container.innerHTML = '<div class="hint">No variables needed.</div>';
      return;
    }
    for (let i = 0; i < t.varCount; i++) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'reply-input reply-var-input';
      input.placeholder = `{{${i + 1}}}`;
      input.dataset.idx = i;
      container.appendChild(input);
    }
  }

  const templateSearchInput = document.getElementById('templateSearchInput');
  const templateDropdown = document.getElementById('templateDropdown');

  function filterTemplates(query) {
    const q = query.trim().toLowerCase();
    return q ? replyTemplates.filter(t => t.name.toLowerCase().includes(q)) : replyTemplates;
  }

  if (templateSearchInput && templateDropdown) {
    templateSearchInput.addEventListener('focus', () => {
      renderTemplateDropdown(filterTemplates(templateSearchInput.value));
      templateDropdown.hidden = false;
    });

    templateSearchInput.addEventListener('input', () => {
      // Typing after a selection was made clears it until a new pick is made,
      // same as any searchable combobox (Chat search box above does the same).
      if (selectedReplyTemplate && templateSearchInput.value !== selectedReplyTemplate.name) {
        selectedReplyTemplate = null;
        const clrBtn = document.getElementById('templateClearBtn');
        if (clrBtn) clrBtn.hidden = true;
        const vCont = document.getElementById('templateVarsContainer');
        if (vCont) vCont.innerHTML = '';
      }
      renderTemplateDropdown(filterTemplates(templateSearchInput.value));
      templateDropdown.hidden = false;
    });

    templateSearchInput.addEventListener('blur', () => {
      setTimeout(() => { if (templateDropdown) templateDropdown.hidden = true; }, 120);
    });
  }

  const clrBtnEl = document.getElementById('templateClearBtn');
  if (clrBtnEl) {
    clrBtnEl.addEventListener('click', () => {
      clearReplyTemplate();
      if (templateSearchInput) templateSearchInput.focus();
    });
  }

  document.querySelectorAll('.reply-mode-switch .reply-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.reply-mode-switch .reply-mode-btn').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      currentReplyMode = btn.dataset.type;
      const tSelect = document.getElementById('templateSelect');
      if (tSelect) tSelect.hidden = currentReplyMode !== 'template';
      if (currentReplyMode !== 'template' && templateDropdown) {
        templateDropdown.hidden = true;
      }
    });
  });

  // ===== Search =====
  document.getElementById('searchInput').addEventListener('input', async (e) => {
    const q = e.target.value.trim();
    const resultsContainer = document.getElementById('searchResults');
    if (q.length < 2) {
      resultsContainer.innerHTML = '';
      resultsContainer.style.display = 'none';
      return;
    }
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      let html = '';
      if (data.contacts && data.contacts.length) {
        html += '<div class="search-section"><strong>Contacts</strong>';
        data.contacts.forEach(c => {
          const displayName = c.name || c.phone;
          html += `<div class="search-result" data-phone="${c.phone}" data-name="${displayName}">${displayName} (${c.phone})</div>`;
        });
        html += '</div>';
      }
      if (data.messages && data.messages.length) {
        html += '<div class="search-section"><strong>Messages</strong>';
        data.messages.forEach(m => {
          html += `<div class="search-result" data-phone="${m.phone}" data-name="${m.phone}">${m.content} (${m.phone})</div>`;
        });
        html += '</div>';
      }
      resultsContainer.innerHTML = html;
      resultsContainer.style.display = html ? 'block' : 'none';
      document.querySelectorAll('.search-result').forEach(el => {
        el.addEventListener('click', () => {
          const phone = el.dataset.phone;
          const name = el.dataset.name || phone;
          openConversation(phone, name);
          resultsContainer.innerHTML = '';
          resultsContainer.style.display = 'none';
          document.getElementById('searchInput').value = '';
        });
      });
    } catch (e) {
      console.error(e);
    }
  });

  // ===== Utility =====
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function normalizePhone(raw) {
    let s = String(raw).replace(/[^\d+]/g, '');
    if (s.startsWith('00')) s = '+' + s.slice(2);
    if (!s.startsWith('+')) s = '+' + s;
    return s;
  }

  // ===== Pull-to-refresh (contact list + open conversation) =====
  // There's no native pull-to-refresh in an installed/standalone PWA, so
  // swiping down did nothing. This adds a small, real one.
  function attachPullToRefresh(el, onRefresh) {
    if (!el || !el.parentNode) return;
    let startY = 0, pulling = false, refreshing = false;
    const indicator = document.createElement('div');
    indicator.className = 'pull-refresh-indicator';
    indicator.textContent = '↓ Pull to refresh';
    el.parentNode.insertBefore(indicator, el);

    el.addEventListener('touchstart', (e) => {
      pulling = el.scrollTop <= 0;
      startY = e.touches[0].clientY;
    }, { passive: true });

    el.addEventListener('touchmove', (e) => {
      if (!pulling || refreshing || el.scrollTop > 0) return;
      const dy = e.touches[0].clientY - startY;
      if (dy > 0) {
        const h = Math.min(dy, 60);
        indicator.style.height = h + 'px';
        indicator.textContent = dy > 60 ? '↑ Release to refresh' : '↓ Pull to refresh';
      }
    }, { passive: true });

    el.addEventListener('touchend', async () => {
      if (!pulling) return;
      const h = parseInt(indicator.style.height || '0', 10);
      pulling = false;
      if (h > 60 && !refreshing) {
        refreshing = true;
        indicator.textContent = 'Refreshing…';
        try { await onRefresh(); } finally { refreshing = false; }
      }
      indicator.style.height = '0';
    });
  }

  attachPullToRefresh(document.getElementById('contactList'), loadContacts);
  attachPullToRefresh(document.getElementById('messagesContainer'), () => (
    currentContact ? refreshMessages(currentContact) : Promise.resolve()
  ));

  // ===== Back-gesture handling =====
  // This is a single-page app with no real per-step URLs, so a system/browser
  // back gesture (like the swipe-back used on mobile) had nothing of its own
  // to undo — it fell through to the browser, which reloaded index.html and
  // dropped the user back on Step 1 instead of just closing the open chat.
  // Pushing one buffer history entry and re-pushing it on every "pop" means
  // that gesture is always caught here first: if a conversation is open it
  // closes back to the chat list, otherwise nothing happens — either way the
  // app itself is never actually navigated away from.
  history.pushState({ app: true }, '', location.href);
  window.addEventListener('popstate', () => {
    if (currentContact) {
      document.getElementById('chatBackBtn').click();
    }
    history.pushState({ app: true }, '', location.href);
  });

  // ===== Push notification deep-linking =====
  // When a push notification is tapped, the service worker either
  // postMessages an already-open tab, or opens a new one with ?openChat=.
  // Either way, land straight in that conversation instead of the template step.
  function openConversationDeepLink(phone) {
    if (!phone) return;
    goToStep(5);
    setTimeout(() => {
      const match = allContacts.find(c => c.phone === phone);
      openConversation(phone, match ? (match.name || phone) : phone);
    }, 300);
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'open-conversation') {
        openConversationDeepLink(event.data.phone);
      }
    });
  }

  // ===== Push notification self-test =====
  // Fires a real push through the same server code path as an incoming
  // WhatsApp reply, and reports back exactly why it did or didn't arrive
  // (missing VAPID keys, no subscribed device yet, a stale/mismatched
  // subscription from an old key, etc.) instead of leaving you guessing.
  const testPushBtn = document.getElementById('testPushBtn');
  if (testPushBtn) {
    testPushBtn.addEventListener('click', async () => {
      const out = document.getElementById('testPushResult');
      out.textContent = 'Sending…';
      try {
        const res = await fetch('/api/push/test', { method: 'POST' });
        const data = await res.json();
        if (data.reason) {
          out.textContent = '✗ ' + data.reason;
        } else if (!data.results || !data.results.length) {
          out.textContent = '✗ No devices subscribed';
        } else {
          const okCount = data.results.filter(r => r.ok).length;
          const lines = data.results.map(r => r.ok
            ? `✓ …${r.endpoint}`
            : `✗ …${r.endpoint} (${r.status || 'error'}: ${r.detail})`);
          out.textContent = `${okCount}/${data.results.length} sent — ` + lines.join(' | ');
        }
      } catch (e) {
        out.textContent = '✗ ' + e.message;
      }
    });
  }

  // ===== Team Members & Personal WhatsApp Reply =====
  async function loadTeamMembers() {
    try {
      const res = await fetch('/api/team');
      if (!res.ok) return;
      teamMembers = await res.json();
      renderTeamMembers();
    } catch (e) {
      console.warn('Failed to load team members', e);
    }
  }

  function renderTeamMembers() {
    const select = document.getElementById('teamMemberSelect');
    if (select) {
      let options = '<option value="">-- Choose Name --</option>';
      teamMembers.forEach(m => {
        options += `<option value="${escapeHtml(m.name)}" ${m.name === activeAgent ? 'selected' : ''}>${escapeHtml(m.name)}</option>`;
      });
      select.innerHTML = options;
      if (activeAgent && teamMembers.some(m => m.name === activeAgent)) {
        select.value = activeAgent;
      }
    }

    const listCont = document.getElementById('teamMemberListContainer');
    if (listCont) {
      if (teamMembers.length === 0) {
        listCont.innerHTML = '<div class="hint" style="padding:12px 0;">No team members added yet.</div>';
      } else {
        let html = '<div class="team-member-chips">';
        teamMembers.forEach(m => {
          html += `
            <div class="team-member-chip">
              <span>👤 ${escapeHtml(m.name)}</span>
              <button type="button" class="chip-delete-btn" data-name="${escapeHtml(m.name)}" title="Remove member">✕</button>
            </div>
          `;
        });
        html += '</div>';
        listCont.innerHTML = html;
        listCont.querySelectorAll('.chip-delete-btn').forEach(btn => {
          btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const name = btn.dataset.name;
            if (confirm(`Remove ${name} from team list?`)) {
              await fetch(`/api/team/${encodeURIComponent(name)}`, { method: 'DELETE' });
              if (activeAgent === name) {
                activeAgent = '';
                localStorage.removeItem('netpack_active_agent');
              }
              await loadTeamMembers();
            }
          });
        });
      }
    }
  }

  function setupTeamMemberHandlers() {
    const select = document.getElementById('teamMemberSelect');
    if (select) {
      select.addEventListener('change', () => {
        activeAgent = select.value.trim();
        if (activeAgent) {
          localStorage.setItem('netpack_active_agent', activeAgent);
        } else {
          localStorage.removeItem('netpack_active_agent');
        }
      });
    }

    const addBtn = document.getElementById('addMemberBtn');
    const modal = document.getElementById('addMemberModal');
    const closeBtn = document.getElementById('closeAddMemberModal');
    const saveBtn = document.getElementById('saveAddMemberBtn');
    const input = document.getElementById('newMemberNameInput');

    if (addBtn && modal) {
      addBtn.addEventListener('click', () => {
        modal.style.display = 'flex';
        renderTeamMembers();
        if (input) {
          input.value = '';
          input.focus();
        }
      });
    }
    if (closeBtn && modal) {
      closeBtn.addEventListener('click', () => {
        modal.style.display = 'none';
      });
    }
    if (saveBtn && input) {
      saveBtn.addEventListener('click', async () => {
        const name = input.value.trim();
        if (!name) {
          alert('Please enter a member name.');
          return;
        }
        try {
          const res = await fetch('/api/team', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Failed to add member');
          activeAgent = name;
          localStorage.setItem('netpack_active_agent', name);
          await loadTeamMembers();
          modal.style.display = 'none';
        } catch (err) {
          alert(err.message);
        }
      });
    }

    // WhatsApp App Selection & Action Handler
    let preferredWaApp = localStorage.getItem('netpack_preferred_wa_app') || 'business';
    const waAppSelect = document.getElementById('waAppSelect');
    const personalWaBtn = document.getElementById('openPersonalWaBtn');
    const personalWaBtnIcon = document.getElementById('personalWaBtnIcon');
    const personalWaBtnText = document.getElementById('personalWaBtnText');

    function updateWaAppUI() {
      if (waAppSelect) {
        waAppSelect.value = preferredWaApp;
      }
      if (personalWaBtnIcon && personalWaBtnText) {
        if (preferredWaApp === 'business') {
          personalWaBtnIcon.textContent = '💼';
          personalWaBtnText.textContent = 'Open WA Business';
        } else if (preferredWaApp === 'regular') {
          personalWaBtnIcon.textContent = '💬';
          personalWaBtnText.textContent = 'Open Regular WA';
        } else {
          personalWaBtnIcon.textContent = '💻';
          personalWaBtnText.textContent = 'Open WA Web';
        }
      }
    }

    if (waAppSelect) {
      waAppSelect.addEventListener('change', () => {
        preferredWaApp = waAppSelect.value;
        localStorage.setItem('netpack_preferred_wa_app', preferredWaApp);
        updateWaAppUI();
      });
    }
    updateWaAppUI();

    if (personalWaBtn) {
      personalWaBtn.addEventListener('click', async () => {
        if (!currentContact) {
          alert('Select a contact first.');
          return;
        }
        if (!activeAgent) {
          const prompted = prompt('Please select or enter your name (e.g. Amit, Kiran) for team tracking:');
          if (prompted && prompted.trim()) {
            activeAgent = prompted.trim();
            localStorage.setItem('netpack_active_agent', activeAgent);
            await fetch('/api/team', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: activeAgent }),
            });
            await loadTeamMembers();
          } else {
            return;
          }
        }

        const cleanPhone = currentContact.replace(/[^\d]/g, '');
        const isAndroid = /android/i.test(navigator.userAgent);
        let appLabel = 'WhatsApp Business';

        if (preferredWaApp === 'business') {
          appLabel = 'WhatsApp Business';
          if (isAndroid) {
            // Android Intent directly targeting WhatsApp Business package
            window.location.href = `intent://send?phone=${cleanPhone}#Intent;scheme=whatsapp;package=com.whatsapp.w4b;end`;
          } else {
            window.open(`https://wa.me/${cleanPhone}`, '_blank');
          }
        } else if (preferredWaApp === 'regular') {
          appLabel = 'Regular WhatsApp';
          if (isAndroid) {
            // Android Intent directly targeting standard WhatsApp package
            window.location.href = `intent://send?phone=${cleanPhone}#Intent;scheme=whatsapp;package=com.whatsapp;end`;
          } else {
            window.open(`https://wa.me/${cleanPhone}`, '_blank');
          }
        } else {
          appLabel = 'WhatsApp Web';
          window.open(`https://web.whatsapp.com/send?phone=${cleanPhone}`, '_blank');
        }

        try {
          const res = await fetch('/api/messages/personal-reply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              phone: currentContact,
              agent_name: activeAgent,
              app_type: appLabel,
            }),
          });
          if (res.ok) {
            const c = allContacts.find(x => x.phone === currentContact);
            if (c) {
              c.last_agent_name = activeAgent;
              c.handled_app = appLabel;
              c.handled_at = new Date().toISOString();
              c.last_message_at = new Date().toISOString();
              c.last_direction = 'outgoing';
              c.unread = 0;
            }
            allContacts.sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));
            renderContactList();

            const badgeEl = document.getElementById('chatLeadBadge');
            if (badgeEl) {
              badgeEl.className = 'chat-lead-badge badge-handled';
              badgeEl.textContent = `✓ Handled by ${activeAgent}`;
              badgeEl.style.display = 'inline-block';
            }

            const hasName = c && c.name && c.name.trim() !== '' && c.name !== currentContact;
            const appIcon = appLabel.includes('Business') ? '💼' : '💬';
            if (hasName) {
              document.getElementById('chatStatus').textContent = `${currentContact} • ${appIcon} Handled by ${activeAgent}`;
            } else {
              document.getElementById('chatStatus').textContent = `${appIcon} Handled by ${activeAgent}`;
            }
            const toggleHandledBtn = document.getElementById('toggleHandledBtn');
            if (toggleHandledBtn) {
              toggleHandledBtn.textContent = '↩ Mark Need Reply';
              toggleHandledBtn.className = 'btn-toggle-handled is-reopen';
              toggleHandledBtn.title = 'Reopen conversation (move back to Need to Reply)';
              toggleHandledBtn.style.display = 'inline-flex';
            }
          }
        } catch (err) {
          console.error('Failed to log personal WhatsApp reply', err);
        }
      });
    }

    const toggleHandledBtn = document.getElementById('toggleHandledBtn');
    if (toggleHandledBtn) {
      toggleHandledBtn.addEventListener('click', async () => {
        if (!currentContact) {
          alert('Select a contact first.');
          return;
        }
        const c = allContacts.find(x => x.phone === currentContact);
        if (!c) return;

        if (isContactHandled(c)) {
          // Reopen: unmark handled
          try {
            const res = await fetch('/api/messages/unmark-handled', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ phone: currentContact }),
            });
            if (res.ok) {
              c.handled_at = null;
              c.last_agent_name = null;
              c.handled_app = null;
              renderContactList();
              openConversation(currentContact, c.name || currentContact);
            }
          } catch (err) {
            console.error('Failed to unmark handled', err);
          }
        } else {
          // Mark handled manually
          if (!activeAgent) {
            const prompted = prompt('Please select or enter your name (e.g. Amit, Kiran) for team tracking:');
            if (prompted && prompted.trim()) {
              activeAgent = prompted.trim();
              localStorage.setItem('netpack_active_agent', activeAgent);
              await fetch('/api/team', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: activeAgent }),
              });
              await loadTeamMembers();
            } else {
              return;
            }
          }

          try {
            const res = await fetch('/api/messages/personal-reply', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                phone: currentContact,
                agent_name: activeAgent,
                app_type: 'Manual',
              }),
            });
            if (res.ok) {
              c.last_agent_name = activeAgent;
              c.handled_app = 'Manual';
              c.handled_at = new Date().toISOString();
              c.unread = 0;
              allContacts.sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));
              renderContactList();
              openConversation(currentContact, c.name || currentContact);
            }
          } catch (err) {
            console.error('Failed to mark handled', err);
          }
        }
      });
    }
  }

  // ===== Init =====
  goToStep(1);
  loadTeamMembers();
  setupTeamMemberHandlers();

  const openChatPhone = new URLSearchParams(location.search).get('openChat');
  if (openChatPhone) {
    openConversationDeepLink(openChatPhone);
    history.replaceState({}, '', location.pathname); // don't reopen on refresh
  }
})();