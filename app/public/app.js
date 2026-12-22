const state = {
  overview: null,
  memoryMap: null,
  proposals: [],
  gaps: null,
  traces: null,
  selectedMemId: null
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2600);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.detail || data.error || `HTTP ${res.status}`);
  return data;
}

function openModal(title, objOrText) {
  $('#modal-title').textContent = title;
  $('#modal-body').textContent = typeof objOrText === 'string' ? objOrText : JSON.stringify(objOrText, null, 2);
  $('#modal-backdrop').classList.add('open');
}

$('#modal-close').addEventListener('click', () => $('#modal-backdrop').classList.remove('open'));
$('#modal-backdrop').addEventListener('click', (e) => {
  if (e.target.id === 'modal-backdrop') $('#modal-backdrop').classList.remove('open');
});

// Theme toggle
$('#theme-toggle').addEventListener('click', () => {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  if (isDark) {
    document.documentElement.removeAttribute('data-theme');
    $('#theme-toggle').textContent = 'Obsidian Dark';
  } else {
    document.documentElement.setAttribute('data-theme', 'dark');
    $('#theme-toggle').textContent = 'Light Editorial';
  }
  if (state.memoryMap) renderMemorySvg(state.memoryMap);
});

// Tab switching
$$('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const target = btn.dataset.tab;
    $$('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${target}`));
    if (target === 'memory-map') await loadMemoryMap();
    if (target === 'promotion-gate') await loadProposals();
    if (target === 'traces') await loadTraces();
    if (target === 'gaps') await loadGaps();
    if (target === 'simulator') await loadSchema();
  });
});

$('#refresh-btn').addEventListener('click', async () => {
  await loadOverview();
  const activeTab = $('.tab-btn.active')?.dataset.tab;
  if (activeTab === 'memory-map') await loadMemoryMap();
  if (activeTab === 'promotion-gate') await loadProposals();
  if (activeTab === 'traces') await loadTraces();
  if (activeTab === 'gaps') await loadGaps();
  showToast('Dashboard refreshed from Meko store');
});

function renderBarChartSvg(title, rows, maxVal, unit = '') {
  const rowH = 38;
  const h = 42 + rows.length * rowH;
  const labelW = 148;
  const barMaxW = 360;
  let body = `<text x="0" y="18" font-size="12" font-weight="600" fill="currentColor" opacity="0.72">${esc(title)}</text>`;
  rows.forEach((r, idx) => {
    const y = 38 + idx * rowH;
    const w = Math.max(2, Math.round((r.value / Math.max(1e-6, maxVal)) * barMaxW));
    body += `
      <text x="0" y="${y + 16}" font-size="12" fill="currentColor" opacity="0.88">${esc(r.label)}</text>
      <rect x="${labelW}" y="${y + 3}" width="${barMaxW}" height="18" rx="9" fill="currentColor" opacity="0.08"></rect>
      <rect x="${labelW}" y="${y + 3}" width="${w}" height="18" rx="9" fill="${r.fill}"></rect>
      <text x="${labelW + barMaxW + 12}" y="${y + 16}" font-family="Google Sans Code, Consolas, monospace" font-size="12" font-weight="600" fill="currentColor">${esc(r.display ?? (r.value + unit))}</text>
    `;
  });
  return `<svg viewBox="0 0 610 ${h}" class="svg-chart">${body}</svg>`;
}

async function loadOverview() {
  const data = await api('/api/traillock/overview');
  state.overview = data;

  const isCloud = data.mode === 'cloud';
  $('#mode-pill').classList.toggle('cloud', isCloud);
  $('#mode-pill-text').textContent = isCloud ? 'MEKO CLOUD LIVE' : 'LOCAL FIDELITY · NODE:SQLITE';
  $('#honesty-banner').textContent = data.banner;
  $('#hero-dp-name').textContent = data.datapack.datapack_name;
  $('#dp-counts-strip').textContent =
    `learnings=${data.datapack.learnings_count} · collective=${data.datapack.collective_memory_count} · kb_chunks=${data.datapack.knowledge_chunk_count} · convs=${data.datapack.conversation_count}`;

  $('#cnt-memories').textContent = data.datapack.memory_count + data.datapack.collective_memory_count;
  $('#cnt-pending').textContent = data.proposals_summary.pending;
  $('#cnt-calls').textContent = data.usage_calls;
  $('#cnt-gaps').textContent = data.gaps_summary.counts.open;

  const b = data.benchmark;
  const searchSaved = data.metrics.context_efficiency?.saved_pct ?? (b?.meko_shared.meko_search_saved_pct ?? 0);
  const relPct = data.metrics.context_relevance?.relevant_pct ?? 0;
  $('#relevance-badge').textContent = `Relevance >=0.5: ${relPct}%`;

  const kpis = b
    ? [
        { label: 'Stream Tokens Dropped', val: `${b.deltas.stream_tokens_reduced_pct}%`, sub: `${b.baseline_silo.tokens_sent_per_event.toLocaleString()} -> ${b.meko_shared.tokens_sent_per_event.toLocaleString()} / event`, featured: true },
        { label: 'Meko Search Saved', val: `${searchSaved}%`, sub: `Exact Meko token_savings formula` },
        { label: 'Attack Recall (Blocked)', val: `${b.meko_shared.recall_pct}%`, sub: `vs ${b.baseline_silo.recall_pct}% siloed (+${b.deltas.recall_gain_pp} pp)` },
        { label: 'False-Positive Lockouts', val: `${b.meko_shared.false_positive_blocks}`, sub: `vs ${b.baseline_silo.false_positive_blocks} benign travelers blocked` },
        { label: 'Penalized Steps-to-Block', val: `${b.meko_shared.mean_steps_to_block}`, sub: `vs ${b.baseline_silo.mean_steps_to_block} (missed = step 5)` },
        { label: 'Context Gaps Flagged', val: `${data.gaps_summary.counts.open}`, sub: `${data.gaps_summary.open.empty} empty · ${data.gaps_summary.open.weak} weak (<0.75)` }
      ]
    : [];

  $('#kpi-strip').innerHTML = kpis.map((k) => `
    <div class="kpi-card ${k.featured ? 'featured' : ''}">
      <div class="kpi-label">${esc(k.label)}</div>
      <div class="kpi-val">${esc(k.val)}</div>
      <div class="kpi-sub">${esc(k.sub)}</div>
    </div>
  `).join('');

  if (b) {
    $('#bench-runtime').textContent = `${b.elapsed_ms} ms`;
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const cMeko = isDark ? '#eef0f4' : '#121317';
    const cBase = isDark ? '#64748b' : '#94a3b8';
    const cAlert = isDark ? '#d66869' : '#9e2a2b';

    $('#chart-recall-fp').innerHTML = renderBarChartSvg('Attack Recall (%) & False Positives', [
      { label: 'Baseline Recall', value: b.baseline_silo.recall_pct, fill: cBase, display: `${b.baseline_silo.recall_pct}%` },
      { label: 'Meko Shared Recall', value: b.meko_shared.recall_pct, fill: cMeko, display: `${b.meko_shared.recall_pct}%` },
      { label: 'Baseline Precision', value: b.baseline_silo.precision_pct, fill: cBase, display: `${b.baseline_silo.precision_pct}%` },
      { label: 'Meko Precision', value: b.meko_shared.precision_pct, fill: cMeko, display: `${b.meko_shared.precision_pct}%` }
    ], 100, '%');

    $('#chart-tokens').innerHTML = renderBarChartSvg('Tokens Sent per Event (1,500-event stream)', [
      { label: 'Baseline (siloed)', value: b.baseline_silo.tokens_sent_per_event, fill: cAlert, display: `${b.baseline_silo.tokens_sent_per_event.toLocaleString()} tok` },
      { label: 'Meko Shared Mem', value: b.meko_shared.tokens_sent_per_event, fill: cMeko, display: `${b.meko_shared.tokens_sent_per_event.toLocaleString()} tok` }
    ], b.baseline_silo.tokens_sent_per_event, ' tok');

    $('#benchmark-table-wrap').innerHTML = `
      <table>
        <thead><tr><th>Metric</th><th>Baseline Siloed</th><th>Meko Shared</th><th>Delta</th></tr></thead>
        <tbody>
          <tr><td>Total Stream Tokens</td><td class="mono">${b.baseline_silo.tokens_sent_total.toLocaleString()}</td><td class="mono"><strong>${b.meko_shared.tokens_sent_total.toLocaleString()}</strong></td><td class="mono">-${b.deltas.stream_tokens_reduced_pct}%</td></tr>
          <tr><td>Wave 1 Recall</td><td class="mono">${b.baseline_silo.wave_recall.wave_1_pct}%</td><td class="mono">${b.meko_shared.wave_recall.wave_1_pct}%</td><td class="mono">+${(b.meko_shared.wave_recall.wave_1_pct - b.baseline_silo.wave_recall.wave_1_pct).toFixed(1)} pp</td></tr>
          <tr><td>Wave 2 Recall</td><td class="mono">${b.baseline_silo.wave_recall.wave_2_pct}%</td><td class="mono">${b.meko_shared.wave_recall.wave_2_pct}%</td><td class="mono">+${b.deltas.wave2_recall_gain_pp} pp</td></tr>
          <tr><td>Wave 3 Recall</td><td class="mono">${b.baseline_silo.wave_recall.wave_3_pct}%</td><td class="mono">${b.meko_shared.wave_recall.wave_3_pct}%</td><td class="mono">+${b.deltas.wave3_recall_gain_pp} pp</td></tr>
          <tr><td>F1 Score</td><td class="mono">${b.baseline_silo.f1_pct}%</td><td class="mono"><strong>${b.meko_shared.f1_pct}%</strong></td><td class="mono">+${b.deltas.f1_gain_pp} pp</td></tr>
          <tr><td>Benign Lookalike FPs</td><td class="mono">${b.baseline_silo.false_positive_blocks}</td><td class="mono"><strong>${b.meko_shared.false_positive_blocks}</strong></td><td class="mono">-${b.deltas.false_positive_reduction_pct}%</td></tr>
          <tr><td>SHA-256 Artifacts</td><td class="mono">0</td><td class="mono">${b.meko_shared.artifacts_created}</td><td class="mono">+${b.meko_shared.artifacts_created}</td></tr>
        </tbody>
      </table>
    `;
  }

  $('#agent-grid').innerHTML = data.agents.map((ag) => `
    <div class="agent-card">
      <div class="agent-head">
        <span class="agent-id">${esc(ag.id)}</span>
        <span class="chip">${esc(ag.channel)}</span>
      </div>
      <div style="font-size:12px; color:var(--muted);">${esc(ag.role)}</div>
    </div>
  `).join('');

  $('#mcp-manifest-wrap').innerHTML = `
    <table>
      <thead><tr><th>Meko MCP Tool</th><th>Role in TrailLock</th></tr></thead>
      <tbody>
        ${data.mcp_manifest.map((t) => `<tr><td class="mono"><strong>${esc(t.name)}</strong></td><td style="font-size:12px;">${esc(t.role)}</td></tr>`).join('')}
      </tbody>
    </table>
  `;
}

// Memory Map
async function loadMemoryMap(q = '') {
  const data = await api(`/api/traillock/memory-map${q ? '?q=' + encodeURIComponent(q) : ''}`);
  state.memoryMap = data;
  $('#map-stats').textContent = `${data.points.length} nodes · ${data.links.length} edges`;
  if (q && data.points.length) {
    const best = [...data.points].sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0))[0];
    if (best) {
      state.selectedMemId = best.id;
      showNodeInspector(best);
    }
  }
  renderMemorySvg(data);
}

function renderMemorySvg(map) {
  const svg = $('#memory-svg');
  const W = 760;
  const H = 460;
  const pad = 54;
  const toX = (x) => pad + ((x + 1) / 2) * (W - pad * 2);
  const toY = (y) => pad + ((1 - y) / 2) * (H - pad * 2);
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const strokeEdge = isDark ? 'rgba(226,232,240,0.16)' : 'rgba(18,19,23,0.12)';
  const colFill = isDark ? '#eef0f4' : '#121317';
  const bgFill = isDark ? '#1b1c20' : '#ffffff';
  const alertColor = isDark ? '#d66869' : '#9e2a2b';

  let html = `<rect x="0" y="0" width="${W}" height="${H}" fill="${bgFill}" rx="16"></rect>`;
  // Crosshair axes
  html += `<line x1="${W / 2}" y1="${pad / 2}" x2="${W / 2}" y2="${H - pad / 2}" stroke="${strokeEdge}" stroke-dasharray="4 4"></line>`;
  html += `<line x1="${pad / 2}" y1="${H / 2}" x2="${W - pad / 2}" y2="${H / 2}" stroke="${strokeEdge}" stroke-dasharray="4 4"></line>`;

  // Edges
  for (const l of map.links) {
    const a = map.points[l.a];
    const b = map.points[l.b];
    if (!a || !b) continue;
    html += `<line x1="${toX(a.x)}" y1="${toY(a.y)}" x2="${toX(b.x)}" y2="${toY(b.y)}" stroke="${strokeEdge}" stroke-width="${0.8 + l.similarity * 1.4}"></line>`;
  }

  // Points
  for (const pt of map.points) {
    const cx = toX(pt.x);
    const cy = toY(pt.y);
    const selected = pt.id === state.selectedMemId;
    const isHit = pt.similarity !== null && pt.similarity >= 0.40;
    const r = pt.state === 'collective' ? 9 : (isHit ? 7.5 : 6);
    if (pt.state === 'collective') {
      html += `<circle class="mem-node" data-id="${esc(pt.id)}" cx="${cx}" cy="${cy}" r="${r}" fill="${colFill}" stroke="${selected || isHit ? alertColor : bgFill}" stroke-width="${selected || isHit ? 2.5 : 1.5}" style="cursor:pointer"></circle>`;
    } else if (pt.state === 'kept') {
      html += `<circle class="mem-node" data-id="${esc(pt.id)}" cx="${cx}" cy="${cy}" r="${r}" fill="#64748b" stroke="${selected ? alertColor : bgFill}" stroke-width="${selected ? 2.5 : 1}" style="cursor:pointer"></circle>`;
    } else {
      html += `<circle class="mem-node" data-id="${esc(pt.id)}" cx="${cx}" cy="${cy}" r="${r}" fill="${bgFill}" stroke="${selected || isHit ? alertColor : (isDark ? '#cbd5e1' : '#334155')}" stroke-width="${selected || isHit ? 2.5 : 2}" style="cursor:pointer"></circle>`;
    }
    if (pt.state === 'collective' && pt.metadata?.asn) {
      html += `<text x="${cx + 12}" y="${cy + 4}" font-family="Google Sans Code, monospace" font-size="10.5" fill="${colFill}" opacity="0.8">${esc(pt.metadata.asn)}</text>`;
    }
  }

  if (map.query) {
    const qx = toX(map.query[0]);
    const qy = toY(map.query[1]);
    html += `<g><circle cx="${qx}" cy="${qy}" r="11" fill="none" stroke="${alertColor}" stroke-width="2"></circle><circle cx="${qx}" cy="${qy}" r="4.5" fill="${alertColor}"></circle><text x="${qx + 14}" y="${qy + 4}" font-family="Google Sans Code, monospace" font-size="11" font-weight="600" fill="${alertColor}">QUERY</text></g>`;
  }

  svg.innerHTML = html;
  svg.querySelectorAll('.mem-node').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.id;
      state.selectedMemId = id;
      const pt = map.points.find((p) => p.id === id);
      if (pt) showNodeInspector(pt);
      renderMemorySvg(map);
    });
  });
}

function showNodeInspector(pt) {
  const badgeClass = pt.state === 'collective' ? 'obsidian' : (pt.state === 'kept' ? 'mono' : '');
  $('#memory-inspector').innerHTML = `
    <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
      <span class="badge ${badgeClass}">${esc(pt.state.toUpperCase())}</span>
      <span class="chip">${esc(pt.agent_id)}</span>
    </div>
    <p style="margin:4px 0; font-size:13px; line-height:1.5;">${esc(pt.text)}</p>
    ${pt.similarity !== null ? `<div class="mono">Query cosine similarity: <strong>${pt.similarity}</strong></div>` : ''}
    <div class="subtle mono">id: ${esc(pt.id)}</div>
    <div class="subtle mono">conv: ${esc(pt.conversation_id || '—')}</div>
    <pre class="code-box" style="max-height:180px;">${esc(JSON.stringify(pt.metadata || {}, null, 2))}</pre>
  `;
}

$('#map-query-btn').addEventListener('click', () => loadMemoryMap($('#map-query-input').value.trim()));
$('#map-clear-btn').addEventListener('click', () => { $('#map-query-input').value = ''; loadMemoryMap(''); });

// Promotion Gate (HITL)
async function loadProposals() {
  const { proposals } = await api('/api/traillock/proposals');
  state.proposals = proposals;
  const pending = proposals.filter((p) => p.status === 'pending').length;
  $('#prop-summary-badge').textContent = `${pending} pending · ${proposals.length} total`;
  $('#cnt-pending').textContent = pending;

  $('#proposal-list').innerHTML = proposals.map((p) => {
    const riskPct = Math.round(p.poisoning_risk * 100);
    const risky = p.poisoning_risk >= 0.38;
    const statusBadge = p.status === 'pending'
      ? '<span class="badge alert">PENDING HITL</span>'
      : (p.status === 'promoted' ? '<span class="badge obsidian">PROMOTED -&gt; KB</span>' : `<span class="badge mono">${esc(p.status.toUpperCase())}</span>`);
    return `
      <div class="prop-card ${esc(p.status)}">
        <div class="prop-top">
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
            ${statusBadge}
            <span class="chip">${esc(p.campaign_signature)}</span>
            <span class="subtle mono">${p.corroboration_count} events · ${esc(p.supporting_agents.join(', '))}</span>
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="subtle">Poisoning risk</span>
            <span class="meter-track"><span class="meter-fill ${risky ? 'risky' : ''}" style="width:${riskPct}%"></span></span>
            <span class="mono">${p.poisoning_risk}</span>
          </div>
        </div>
        <p style="margin:6px 0; font-size:13px;">${esc(p.proposed_text)}</p>
        ${p.review_note ? `<div class="subtle">Review: <strong>${esc(p.reviewer || '')}</strong> — ${esc(p.review_note)}</div>` : ''}
        <div class="prop-actions">
          ${p.status === 'pending' ? `
            <button class="btn-pill primary" data-act="approve_promote" data-id="${esc(p.proposal_id)}">Approve -&gt; memory_promote</button>
            <button class="btn-pill" data-act="keep_private" data-id="${esc(p.proposal_id)}">Keep Private (keep_as_memory)</button>
            <button class="btn-pill danger" data-act="dismiss" data-id="${esc(p.proposal_id)}">Dismiss</button>
          ` : ''}
          ${p.artifact_sha256 ? `<button class="btn-pill mono" data-sha="${esc(p.artifact_sha256)}">Evidence SHA-256: ${esc(p.artifact_sha256.slice(0, 12))}...</button>` : ''}
        </div>
      </div>
    `;
  }).join('');

  $('#proposal-list').querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/traillock/proposals/${encodeURIComponent(btn.dataset.id)}/review`, {
          method: 'POST',
          body: JSON.stringify({
            action: btn.dataset.act,
            reviewer: 'human_analyst_demo',
            note: btn.dataset.act === 'approve_promote'
              ? 'Verified cross-agent evidence; promoted to collective KB.'
              : 'Kept out of collective memory via HITL control.'
          })
        });
        showToast(`Executed ${res.meko_tool_called} -> ${res.status}`);
        await loadOverview();
        await loadProposals();
      } catch (err) {
        showToast(`Error: ${err.message}`);
      }
    });
  });

  $('#proposal-list').querySelectorAll('button[data-sha]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const { artifacts } = await api('/api/traillock/artifacts');
      const match = artifacts.find((a) => a.content_hash === btn.dataset.sha);
      if (match) {
        const full = await api(`/api/traillock/artifacts/${encodeURIComponent(match.artifact_id)}`);
        openModal(`Forensic Artifact: ${full.filename}`, full.decoded_json || full);
      }
    });
  });

  const log = state.overview?.hitl_log || [];
  $('#hitl-log-wrap').innerHTML = log.length
    ? `<table><thead><tr><th>Time</th><th>Action</th><th>Actor</th><th>Meko Tool</th><th>Rationale</th></tr></thead><tbody>
        ${log.map((l) => `<tr><td class="mono">${esc(l.created_at.slice(11, 19))}</td><td><span class="chip">${esc(l.action)}</span></td><td class="mono">${esc(l.actor)}</td><td class="mono">${esc(l.meko_tool_called)}</td><td style="font-size:12px;">${esc(l.rationale)}</td></tr>`).join('')}
      </tbody></table>`
    : `<p class="subtle" style="padding:14px;">No manual HITL decisions yet. Approve or keep a pending proposal above to write an immutable audit entry.</p>`;
}

// Decision Traces
async function loadTraces() {
  const data = await api('/api/traillock/traces');
  state.traces = data;
  $('#calls-table-wrap').innerHTML = `
    <table>
      <thead><tr><th>ID</th><th>Tool</th><th>Agent</th><th>ms</th><th>Sent / Saved</th></tr></thead>
      <tbody>
        ${data.usage.recent.map((c) => `
          <tr class="clickable" data-call-id="${c.id}">
            <td class="mono">#${c.id}</td>
            <td class="mono"><strong>${esc(c.tool)}</strong></td>
            <td class="mono" style="font-size:11.5px;">${esc(c.agent_id)}</td>
            <td class="mono">${c.ms}</td>
            <td class="mono">${c.tokens_if_raw ? `${c.tokens_sent} / ${c.tokens_saved}` : '—'}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  $('#calls-table-wrap').querySelectorAll('tr[data-call-id]').forEach((row) => {
    row.addEventListener('click', async () => {
      $('#calls-table-wrap').querySelectorAll('tr').forEach((r) => r.classList.remove('selected-row'));
      row.classList.add('selected-row');
      const full = await api(`/api/traillock/calls/${row.dataset.callId}`);
      $('#trace-detail').innerHTML = `
        <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
          <span class="badge obsidian">${esc(full.tool)}</span>
          <span class="chip">${esc(full.agent_id)}</span>
          <span class="badge mono">${full.ms} ms</span>
          <span class="badge mono">high=${full.score_high} mid=${full.score_mid} low=${full.score_low}</span>
        </div>
        <div class="subtle mono" style="margin-bottom:8px; overflow-wrap:anywhere;">Steps: ${esc(JSON.stringify(full.steps))}</div>
        <pre class="code-box" style="margin-bottom:10px;">${esc(JSON.stringify({ args: full.args, reply: full.reply }, null, 2))}</pre>
      `;
    });
  });

  // Auto-open the most informative recent context_search trace immediately.
  const firstSearch = data.usage.recent.find((c) => c.tool === 'context_search') || data.usage.recent[0];
  if (firstSearch) {
    const targetRow = $('#calls-table-wrap').querySelector(`tr[data-call-id="${firstSearch.id}"]`);
    if (targetRow) targetRow.click();
  }

  $('#conv-table-wrap').innerHTML = `
    <table>
      <thead><tr><th>Conversation ID</th><th>Agent</th><th>Title</th><th>Turns</th></tr></thead>
      <tbody>
        ${data.conversations.map((cv) => `
          <tr class="clickable" data-conv-id="${esc(cv.id)}">
            <td class="mono">${esc(cv.id.slice(0, 12))}...</td>
            <td class="mono">${esc(cv.agent_id)}</td>
            <td>${esc(cv.title)}</td>
            <td class="mono">${cv.message_count}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  $('#conv-table-wrap').querySelectorAll('tr[data-conv-id]').forEach((row) => {
    row.addEventListener('click', async () => {
      const conv = await api(`/api/traillock/conversations/${encodeURIComponent(row.dataset.convId)}`);
      openModal(`Conversation Trace: ${conv.title}`, {
        id: conv.id,
        agent_id: conv.agent_id,
        messages: conv.messages.map((m) => ({ input: m.input, output: m.output, reasoning: m.reasoning, plan: m.plan })),
        linked_calls: conv.calls
      });
    });
  });
}

// Context Gaps
async function loadGaps() {
  const data = await api('/api/traillock/gaps?state=all');
  state.gaps = data;
  $('#gaps-badge').textContent = `${data.counts.open} open · ${data.counts.taught} taught · ${data.counts.dismissed} dismissed`;
  $('#cnt-gaps').textContent = data.counts.open;

  $('#gaps-list').innerHTML = data.questions.slice(0, 20).map((g) => `
    <div class="prop-card ${g.state === 'open' ? 'pending' : (g.state === 'taught' ? 'promoted' : '')}">
      <div class="prop-top">
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <span class="badge ${g.quality === 'empty' ? 'alert' : 'mono'}">${esc(g.quality.toUpperCase())}</span>
          <span class="badge mono">${esc(g.state.toUpperCase())}</span>
          <span class="subtle mono">asks=${g.asks} · top_score=${g.top_score ?? 'null'} · tool=${esc(g.tool)}</span>
        </div>
        <span class="subtle mono">${esc(g.agents.join(', '))}</span>
      </div>
      <div class="mono" style="margin:4px 0; font-size:12.5px;"><strong>"${esc(g.query)}"</strong></div>
      ${g.taught ? `<div class="subtle">Taught memory: <span class="mark-hl">${esc(g.taught.text)}</span></div>` : ''}
      ${g.state === 'open' ? `
        <div class="teach-inline">
          <input type="text" placeholder="Teach Meko a durable remediation fact for this gap..." data-teach-input="${esc(g.key)}" />
          <button class="btn-pill primary" data-teach-btn="${esc(g.key)}">Teach Gap</button>
          <button class="btn-pill" data-dismiss-btn="${esc(g.key)}">Dismiss</button>
        </div>
      ` : ''}
    </div>
  `).join('');

  $('#gaps-list').querySelectorAll('button[data-teach-btn]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.teachBtn;
      const input = $('#gaps-list').querySelector(`input[data-teach-input="${CSS.escape(key)}"]`);
      const text = input?.value.trim() || 'CTAP2 PIN-bypass relay (AS51847 / fp_pk66e1): force hardware FIDO2 re-attestation and hold beneficiary swaps for 48h.';
      try {
        await api('/api/traillock/gaps/teach', { method: 'POST', body: JSON.stringify({ key, text, actor: 'human_analyst_demo' }) });
        showToast('Gap taught -> saved via memory_add');
        await loadOverview();
        await loadGaps();
      } catch (err) {
        showToast(`Error: ${err.message}`);
      }
    });
  });

  $('#gaps-list').querySelectorAll('button[data-dismiss-btn]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api('/api/traillock/gaps/mark', { method: 'POST', body: JSON.stringify({ key: btn.dataset.dismissBtn, state: 'dismissed', actor: 'human_analyst_demo' }) });
      showToast('Context gap dismissed');
      await loadOverview();
      await loadGaps();
    });
  });
}

// Live Simulator
$$('.sim-btn-card').forEach((card) => {
  card.addEventListener('click', async () => {
    const scenario = card.dataset.scenario;
    $('#sim-result').innerHTML = `<p class="subtle">Running live Meko context_search for ${esc(scenario)}...</p>`;
    try {
      const res = await api('/api/traillock/simulate', { method: 'POST', body: JSON.stringify({ scenario }) });
      $('#sim-result').innerHTML = `
        <div class="grid-equal">
          <div class="compare-box">
            <span class="badge mono">Baseline (Siloed Single-Channel)</span>
            <h3 style="margin:10px 0 4px; font-family:var(--font-mono);">${esc(res.baseline.decision.toUpperCase())} · risk ${res.baseline.risk_score}</h3>
            <p class="subtle mono" style="margin:0;">Tokens sent: ${res.baseline.tokens_sent.toLocaleString()} (full KB + window stuffed)</p>
          </div>
          <div class="compare-box highlight">
            <span class="badge" style="background:rgba(255,255,255,0.16); color:#fff; border:none;">TrailLock (Meko Shared Memory)</span>
            <h3 style="margin:10px 0 4px; font-family:var(--font-mono);">${esc(res.meko.decision.toUpperCase())} · risk ${res.meko.risk_score}</h3>
            <p class="mono" style="margin:0; opacity:0.86;">Tokens sent: ${res.meko.tokens_sent.toLocaleString()} / ${res.meko.tokens_if_raw.toLocaleString()} (${res.meko.saved_pct}% saved) · ${res.meko.context_gap ? 'CONTEXT GAP FLAGGED' : (res.meko.promoted_hit ? 'HIT PROMOTED KB MEMORY' : 'MATCHED RUNBOOK/MEMORY')}</p>
          </div>
        </div>
        <div class="bento" style="background:var(--bg); margin-bottom:0;">
          <div class="bento-title" style="font-size:14px; margin-bottom:8px;">Retrieved Meko Context Slice (conv ${esc(res.conversation_id.slice(0, 12))}...)</div>
          <pre class="code-box">${esc(JSON.stringify({ kb_hits: res.meko.kb_hits.map((k) => ({ match: k.match_type, score: k.score, source: k.metadata_filters?.source || 'runbook', text: k.chunk_text.slice(0, 140) })), memory_hits: res.meko.memory_hits.map((m) => ({ score: m.score, agent: m.agent_id, text: m.memory })) }, null, 2))}</pre>
        </div>
      `;
      await loadOverview();
    } catch (err) {
      $('#sim-result').innerHTML = `<p style="color:var(--alert);">Simulation error: ${esc(err.message)}</p>`;
    }
  });
});

async function loadSchema() {
  const { sql } = await api('/api/traillock/schema');
  $('#schema-box').textContent = sql;
}

// Initial boot
loadOverview().catch((err) => showToast(`Load failed: ${err.message}`));
