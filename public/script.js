(() => {
  const state = {
    template: null,      // { name, language, bodyText, varCount }
    cacheId: null,
    columns: [],
    rowCount: 0,
    validCount: 0,
    phoneCol: null,
    varColumns: [],      // ordered, one per {{n}}
    preview: [],
    buttonParam: { mode: 'fixed', value: '', column: null }, // Copy Code button value
  };

  // ---------------- Rail / step navigation ----------------
  function goToStep(n) {
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('is-active', p.dataset.panel == n));
    document.querySelectorAll('.rail-step').forEach(s => {
      const stepNum = Number(s.dataset.step);
      s.classList.toggle('is-active', stepNum === n);
      s.classList.toggle('is-done', stepNum < n);
    });
    if (n === 3) renderMatchStep();
    if (n === 4) renderSendSummary();
    if (n === 5) {
      loadContacts();
      document.getElementById('messagesContainer').innerHTML = '<div class="hint">Choose a contact to start chatting</div>';
      document.getElementById('chatHeader').innerHTML = '<span>Select a contact</span>';
      document.getElementById('replyArea').hidden = true;
      currentContact = null;
    }
    if (n === 6) loadCampaignHistory();
    if (n !== 5 && chatPollTimer) { clearInterval(chatPollTimer); chatPollTimer = null; }
  }

  document.querySelectorAll('.rail-step').forEach(btn => {
    btn.addEventListener('click', () => goToStep(Number(btn.dataset.step)));
  });
  document.querySelectorAll('[data-back]').forEach(btn => {
    btn.addEventListener('click', () => goToStep(Number(btn.dataset.back)));
  });

  // ---------------- Step 1: Templates ----------------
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
    // Reset the button-parameter mapping whenever a different template is
    // picked — a fixed value from a previous coupon template shouldn't
    // silently carry over. Default to "fixed", prefilled with the template's
    // own example code, since that's the common case (one code, same for
    // everyone) and least likely to trip people up.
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
      if (!res.ok) throw new Error(data.error?.message || data.error || 'Failed to fetch templates');
      list.innerHTML = '';
      const templates = data.data || [];
      if (templates.length === 0) {
        hint.textContent = 'No templates found on this WhatsApp Business Account yet.';
        return;
      }
      hint.textContent = `${templates.length} template(s) found — click one to use it.`;
      templates.forEach(t => {
        const bodyComp = (t.components || []).find(c => c.type === 'BODY');
        // ---- IMPROVED BUTTON DETECTION ----
        let copyCodeExample = '';
        // Helper to find a COPY_CODE button inside any component
        const findCopyCode = (comp) => {
          if (!comp) return null;
          // If comp itself is a button with type COPY_CODE
          if (comp.type === 'COPY_CODE') return comp;
          // If comp has a 'buttons' array (from BUTTONS)
          if (comp.buttons && Array.isArray(comp.buttons)) {
            return comp.buttons.find(b => b.type === 'COPY_CODE');
          }
          // If comp has a 'button' object (from BUTTON)
          if (comp.button && comp.button.type === 'COPY_CODE') {
            return comp.button;
          }
          // If comp has a 'button' array (rare)
          if (comp.button && Array.isArray(comp.button)) {
            return comp.button.find(b => b.type === 'COPY_CODE');
          }
          return null;
        };

        // Look through all components for a button container
        for (const comp of (t.components || [])) {
          if (comp.type === 'BUTTONS' || comp.type === 'BUTTON') {
            const btn = findCopyCode(comp);
            if (btn && btn.example && btn.example.length > 0) {
              copyCodeExample = btn.example[0] || '';
              break;
            }
          }
        }
        // If still not found, search all components recursively
        if (!copyCodeExample) {
          for (const comp of (t.components || [])) {
            const btn = findCopyCode(comp);
            if (btn && btn.example && btn.example.length > 0) {
              copyCodeExample = btn.example[0] || '';
              break;
            }
          }
        }
        // ---- END IMPROVED DETECTION ----
        const item = document.createElement('div');
        item.className = 'template-item';
        item.dataset.name = t.name;
        const statusClass = t.status === 'APPROVED' ? 'status-approved' : (t.status === 'REJECTED' ? 'status-rejected' : 'status-pending');
        item.innerHTML = `
          <div>
            <div class="template-item-name">${t.name}</div>
            <div class="hint">${t.language || ''}${bodyComp ? ' · ' + escapeHtml(bodyComp.text).slice(0, 60) : ''}${copyCodeExample ? ' · has Copy Code button' : ''}</div>
          </div>
          <span class="template-item-status ${statusClass}">${(t.status || 'unknown').toLowerCase()}</span>
        `;
        item.addEventListener('click', () => {
          if (t.status !== 'APPROVED') {
            hint.textContent = `"${t.name}" is not approved yet (${t.status}). Pick an approved template.`;
            hint.className = 'hint is-error';
            return;
          }
          // Pass the detected example code (if any) to selectTemplate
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
    hint.textContent = 'Submitting to Meta…';
    hint.className = 'hint';
    try {
      const res = await fetch('/api/templates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || JSON.stringify(data.error) || 'Failed to create template');
      hint.textContent = 'Submitted — check the "Use existing" tab in a few minutes once Meta approves it.';
      hint.className = 'hint is-ok';
      e.target.reset();
    } catch (e2) {
      hint.textContent = e2.message;
      hint.className = 'hint is-error';
    }
  });

  document.getElementById('toStep2').addEventListener('click', () => goToStep(2));

  // ---------------- Step 2: Upload ----------------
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
      state.preview = data.preview;

      hint.textContent = `Loaded ${data.row_count} rows from ${file.name}.`;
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

  // ---------------- Step 3: Match columns ----------------
  function renderMatchStep() {
    const phoneSelect = document.getElementById('phoneColSelect');
    phoneSelect.innerHTML = state.columns.map(c =>
      `<option value="${escapeHtml(c)}" ${c === state.phoneCol ? 'selected' : ''}>${escapeHtml(c)}</option>`
    ).join('');
    phoneSelect.onchange = () => { state.phoneCol = phoneSelect.value; updateMessagePreview(); };
    state.phoneCol = phoneSelect.value;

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
      container.innerHTML = '<div class="hint">This template has no variables — nothing to map.</div>';
    }

    renderButtonParamRow();
    updateMessagePreview();
  }

  // WhatsApp always requires a coupon-code value at send time for a Copy
  // Code button, even when the code never changes — the template's own
  // "example code" only satisfies Meta's approval review and is never
  // actually sent. So if the selected template has one, this row lets the
  // user either type one fixed code for the whole broadcast, or map it to a
  // spreadsheet column (for per-recipient codes).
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
          <option value="fixed" ${bp.mode === 'fixed' ? 'selected' : ''}>Same code for everyone</option>
          <option value="column" ${bp.mode === 'column' ? 'selected' : ''}>From a spreadsheet column</option>
        </select>
        <input type="text" id="buttonParamValue" placeholder="e.g. UK15DIS" value="${escapeHtml(bp.value || '')}"
               ${bp.mode !== 'fixed' ? 'hidden' : ''}>
        <select id="buttonParamColumn" ${bp.mode !== 'column' ? 'hidden' : ''}>${columnOptions}</select>
      </div>
      <small>WhatsApp requires this value every time the template is sent, even though it's the same code Meta already has on file as the button's example.</small>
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
      text += `\n\n[Copy Code button → ${code || '(empty)'}]`;
    }
    el.textContent = text;
  }

  document.getElementById('toStep4').addEventListener('click', () => goToStep(4));

  // ---------------- Step 4: Send ----------------
  function renderSendSummary() {
    const el = document.getElementById('sendSummary');
    let buttonLine = '';
    if (state.template?.hasCopyCode) {
      const bp = state.buttonParam;
      buttonLine = bp.mode === 'fixed'
        ? `<br>Coupon code: <b>${escapeHtml(bp.value || '(empty)')}</b> (same for everyone)`
        : `<br>Coupon code: from column <b>${escapeHtml(bp.column || '—')}</b> (per recipient)`;
    }
    el.innerHTML = `
      Template: <b>${escapeHtml(state.template?.name || '—')}</b><br>
      Recipients: <b>${state.validCount}</b> of ${state.rowCount} rows have a valid phone number<br>
      Phone column: <b>${escapeHtml(state.phoneCol || '—')}</b>${buttonLine}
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
          template_name: state.template.name,
          language: state.template.language,
          var_columns: state.varColumns,
          button_param: state.template.hasCopyCode ? state.buttonParam : null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to start send job');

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

  // There's no server-side background thread anymore — each call to
  // /api/send/<jobId>/step processes one small batch and returns. This loop
  // is what actually drives the broadcast forward, one batch at a time,
  // for as long as this tab stays open.
  let stepping = false;

  function pollJob(jobId, { resumed = false } = {}) {
    currentJobId = jobId;
    const logEl = document.getElementById('sendLog');
    if (!resumed) logEl.innerHTML = '';

    async function tick() {
      if (stepping) return; // don't overlap calls if one is slow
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

    tick(); // kick off immediately instead of waiting for the first interval
    pollTimer = setInterval(tick, 900);
  }

  // Resume a campaign that's still 'running' — e.g. the tab was closed
  // mid-send. Loads the log already recorded, then keeps stepping it.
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
    } catch (e) { /* fall through and just keep stepping */ }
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

  // ---------------- Campaign history (Step 6) ----------------
  async function loadCampaignHistory() {
    const container = document.getElementById('campaignHistoryList');
    container.innerHTML = '<div class="hint">Loading…</div>';
    try {
      const res = await fetch('/api/campaigns');
      const campaigns = await res.json();
      if (!res.ok) throw new Error(campaigns.error || 'Failed to load campaign history');
      if (campaigns.length === 0) {
        container.innerHTML = '<div class="hint">No campaigns sent yet.</div>';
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
              ${c.status === 'running' ? `<button class="btn btn-small" data-resume="${c.job_id}" data-total="${c.total}">Resume sending</button>` : ''}
              <button class="btn btn-small" data-export="${c.job_id}">Export CSV</button>
              ${c.failed > 0 ? `<button class="btn btn-small" data-retry="${c.job_id}">Retry failed</button>` : ''}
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
            btn.textContent = 'Retry failed';
          }
        });
      });
    } catch (e) {
      container.innerHTML = `<div class="hint is-error">${escapeHtml(e.message)}</div>`;
    }
  }

  // ---------------- Chat (Step 5) ----------------
  let currentContact = null;
  let chatMessages = [];
  let chatPollTimer = null;
  let replyTemplates = []; // [{name, language, bodyText, varCount}]
  let displayedMessageIds = new Set();  // cache for incremental rendering

  async function loadContacts() {
    const container = document.getElementById('contactList');
    try {
      const res = await fetch('/api/contacts');
      const contacts = await res.json();
      if (!res.ok) throw new Error(contacts.error || 'Failed to fetch contacts');
      if (contacts.length === 0) {
        container.innerHTML = '<div class="hint">No conversations yet.</div>';
        return;
      }
      let html = '';
      contacts.forEach(c => {
        const displayName = c.name || c.phone;
        const unreadBadge = c.unread > 0 ? `<span class="unread-badge">${c.unread}</span>` : '';
        html += `
          <div class="contact-item" data-phone="${escapeHtml(c.phone)}" data-name="${escapeHtml(displayName)}">
            <div class="contact-info">
              <div class="contact-phone">${escapeHtml(displayName)}</div>
              <div class="contact-last">${c.last_message_at ? new Date(c.last_message_at).toLocaleString() : ''}</div>
            </div>
            ${unreadBadge}
          </div>
        `;
      });
      container.innerHTML = html;
      container.querySelectorAll('.contact-item').forEach(el => {
        el.addEventListener('click', () => {
          openConversation(el.dataset.phone, el.dataset.name);
        });
      });
    } catch (e) {
      container.innerHTML = `<div class="hint is-error">${escapeHtml(e.message)}</div>`;
    }
  }

  async function openConversation(phone, name) {
    currentContact = phone;
    document.querySelectorAll('.contact-item').forEach(el => el.classList.remove('selected'));
    const selectedEl = document.querySelector(`.contact-item[data-phone="${phone}"]`);
    if (selectedEl) selectedEl.classList.add('selected');

    const displayName = name || phone;
    document.getElementById('chatHeader').innerHTML = `<strong>${escapeHtml(displayName)}</strong>`;
    document.getElementById('replyArea').hidden = false;

    if (chatPollTimer) clearInterval(chatPollTimer);
    await refreshMessages(phone);
    await loadTemplatesForReply();
    chatPollTimer = setInterval(() => refreshMessages(phone), 5000);
  }

  async function refreshMessages(phone) {
    try {
      const res = await fetch(`/api/messages/${phone}`);
      const msgs = await res.json();
      if (!res.ok) throw new Error(msgs.error || 'Failed to fetch messages');
      chatMessages = msgs;
      updateMessagesIncremental(msgs);
    } catch (e) {
      document.getElementById('messagesContainer').innerHTML = `<div class="hint is-error">${escapeHtml(e.message)}</div>`;
    }
  }

  function updateMessagesIncremental(newMsgs) {
    const container = document.getElementById('messagesContainer');
    // If container is empty or we have no messages, render all
    if (!container.children.length || newMsgs.length === 0) {
      renderMessagesFull(newMsgs);
      return;
    }

    // Get current message IDs from cache
    const currentIds = new Set(displayedMessageIds);
    const newIds = new Set(newMsgs.map(m => m.id));

    // Find new messages (those not in currentIds)
    const newMessages = newMsgs.filter(m => !currentIds.has(m.id));

    // Find messages that exist but might have status changed (update them)
    const existingMessages = newMsgs.filter(m => currentIds.has(m.id));

    // Update statuses for existing messages
    existingMessages.forEach(msg => {
      const msgEl = container.querySelector(`[data-msg-id="${msg.id}"]`);
      if (msgEl) {
        const statusEl = msgEl.querySelector('.msg-status');
        if (statusEl && msg.status) {
          statusEl.textContent = msg.status;
          statusEl.className = `msg-status msg-status-${escapeHtml(msg.status)}`;
        }
      }
    });

    // Append new messages
    if (newMessages.length > 0) {
      // Sort new messages by timestamp (they should already be sorted)
      newMessages.forEach(msg => {
        const el = createMessageElement(msg);
        container.appendChild(el);
        displayedMessageIds.add(msg.id);
      });
      // Scroll to bottom only if new messages arrived
      container.scrollTop = container.scrollHeight;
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
    msgs.forEach(msg => {
      const el = createMessageElement(msg);
      container.appendChild(el);
      displayedMessageIds.add(msg.id);
    });
    container.scrollTop = container.scrollHeight;
  }

  function createMessageElement(msg) {
    const div = document.createElement('div');
    div.className = `message ${msg.direction === 'incoming' ? 'msg-incoming' : 'msg-outgoing'}`;
    div.dataset.msgId = msg.id;

    const content = document.createElement('div');
    content.className = 'msg-content';
    content.textContent = msg.content;
    div.appendChild(content);

    const time = document.createElement('div');
    time.className = 'msg-time';
    time.textContent = new Date(msg.timestamp).toLocaleString();
    div.appendChild(time);

    if (msg.template_name) {
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = `template: ${msg.template_name}`;
      div.appendChild(meta);
    }

    if (msg.direction === 'outgoing' && msg.status) {
      const status = document.createElement('div');
      status.className = `msg-status msg-status-${escapeHtml(msg.status)}`;
      status.textContent = msg.status;
      div.appendChild(status);
    }

    return div;
  }

  async function loadTemplatesForReply() {
    try {
      const res = await fetch('/api/templates');
      const data = await res.json();
      if (!res.ok) throw new Error('Failed to fetch templates');
      replyTemplates = (data.data || [])
        .filter(t => t.status === 'APPROVED')
        .map(t => {
          const bodyComp = (t.components || []).find(c => c.type === 'BODY');
          const bodyText = bodyComp ? bodyComp.text : '';
          return { name: t.name, language: t.language, bodyText, varCount: countVars(bodyText) };
        });
      const select = document.getElementById('templateNameSelect');
      select.innerHTML = '<option value="">Select template</option>';
      replyTemplates.forEach(t => {
        const opt = document.createElement('option');
        opt.value = t.name;
        opt.textContent = t.name;
        select.appendChild(opt);
      });
      renderReplyVarInputs();
    } catch (e) {
      console.error('Template fetch error:', e);
    }
  }

  function renderReplyVarInputs() {
    const container = document.getElementById('templateVarsContainer');
    const name = document.getElementById('templateNameSelect').value;
    const t = replyTemplates.find(x => x.name === name);
    container.innerHTML = '';
    if (!t || t.varCount === 0) {
      if (t) container.innerHTML = '<div class="hint">This template has no variables.</div>';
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

  document.getElementById('templateNameSelect').addEventListener('change', renderReplyVarInputs);

  document.querySelectorAll('.reply-type-toggle .btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.reply-type-toggle .btn').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      const type = btn.dataset.type;
      document.getElementById('templateSelect').hidden = type !== 'template';
    });
  });

  document.getElementById('sendReplyBtn').addEventListener('click', async () => {
    const phone = currentContact;
    if (!phone) {
      alert('Select a contact first.');
      return;
    }
    const typeBtn = document.querySelector('.reply-type-toggle .btn.is-active');
    const type = typeBtn ? typeBtn.dataset.type : 'freeform';
    const payload = { phone, type };
    let clearInput = () => {};

    if (type === 'freeform') {
      const input = document.getElementById('replyInput');
      const content = input.value.trim();
      if (!content) {
        alert('Please enter a message.');
        return;
      }
      payload.content = content;
      clearInput = () => { input.value = ''; };
    } else {
      const templateName = document.getElementById('templateNameSelect').value;
      if (!templateName) {
        alert('Please select a template.');
        return;
      }
      const t = replyTemplates.find(x => x.name === templateName);
      const varInputs = Array.from(document.querySelectorAll('.reply-var-input'));
      if (varInputs.some(inp => !inp.value.trim())) {
        alert('Please fill in every template variable.');
        return;
      }
      payload.template_name = templateName;
      payload.language = t ? t.language : 'en_US';
      payload.variables = varInputs.map(inp => inp.value.trim());
      clearInput = () => { varInputs.forEach(inp => { inp.value = ''; }); };
    }

    try {
      const res = await fetch('/api/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || 'Failed to send');
      clearInput();
      await refreshMessages(phone);
      await loadContacts();
    } catch (e) {
      document.getElementById('replyHint').textContent = e.message;
      document.getElementById('replyHint').className = 'hint is-error';
    }
  });

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
})();