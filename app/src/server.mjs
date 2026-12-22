import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { APP_ROOT, loadConfig } from './config.mjs';
import { MekoClient } from './meko_client.mjs';
import { AGENT_PROFILES } from './agents.mjs';
import { TrailLockDomainStore } from './domain_store.mjs';
import { TrailLockOrchestrator } from './orchestrator.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

const MCP_TOOLS_MANIFEST = [
  { name: 'datapack_create', kind: 'mcp', role: 'Provision isolated governed datapack workspace' },
  { name: 'datapack_describe', kind: 'mcp', role: 'Live counts: learnings, collective memories, KB chunks, conversations' },
  { name: 'context_search', kind: 'mcp', role: 'Unified hybrid retrieval across memory, KB, conversations + token_savings' },
  { name: 'memory_add', kind: 'mcp', role: 'Store verbatim learning (promotion_action = "") with actor & metadata' },
  { name: 'memory_search', kind: 'mcp', role: 'Vector + BM25 + entity-boost search (0.2 floor; filters local only)' },
  { name: 'memory_get_all', kind: 'mcp', role: 'List learnings/kept memories or promoted: true collective memories' },
  { name: 'memory_promote', kind: 'mcp', role: 'HITL-gated promotion: learning → promoted_memories + KB chunk' },
  { name: 'conversation_create', kind: 'mcp', role: 'Idempotent 32-hex SHA-256 session ID per agent incident' },
  { name: 'conversation_add_message', kind: 'mcp', role: 'Verbatim turn with reasoning, plan, and search indexing (>=40 chars)' },
  { name: 'knowledgebase_upload_document', kind: 'mcp', role: 'Chunk and index runbooks (SHA-256 deduped)' },
  { name: 'knowledgebase_search', kind: 'mcp', role: 'Hybrid search over runbooks and promoted collective memories' },
  { name: 'artifact_put', kind: 'mcp', role: 'Store SHA-256 deduped forensic evidence bundle (<=5 MiB)' },
  { name: 'artifact_get', kind: 'mcp', role: 'Retrieve inline base64 forensic evidence for audit replay' },
  { name: 'GET /api/v1/datapacks/:id/metrics', kind: 'rest', role: 'Meko REST efficiency (saved %) & score-band relevance (>=0.5)' },
  { name: 'POST /api/v1/keep-as-memory', kind: 'rest', role: 'Meko REST private-keep guardrail (blocks collective promotion)' }
];

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const ch of req) {
    bytes += ch.length;
    if (bytes > 1024 * 1024) throw new Error('Body too large');
    chunks.push(ch);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function resolveDefaultDatapackId(meko, config) {
  if (config.datapackId) return config.datapackId;
  try {
    const list = await meko.datapackList({ limit: 5 });
    const arr = Array.isArray(list) ? list : (list?.datapacks || []);
    const match = arr.find((d) => d.datapack_name === config.datapackName || d.name === config.datapackName) || arr[0];
    return match?.datapack_id || match?.id || '';
  } catch {
    return '';
  }
}

function loadBenchmarkResults() {
  const p = path.join(APP_ROOT, 'benchmarks', 'results.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

export function createServer(config = loadConfig()) {
  const meko = new MekoClient(config);
  const domainStore = new TrailLockDomainStore({ config, existingSqliteDb: meko.db });
  const orch = new TrailLockOrchestrator(meko, domainStore);
  const publicDir = path.join(APP_ROOT, 'public');

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const p = url.pathname;
      const method = req.method || 'GET';

      // Health & Mode Transparency
      if (p === '/healthz' && method === 'GET') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        return sendJson(res, 200, {
          ok: true,
          mode: config.mode,
          domain_store_backend: domainStore.backend,
          banner: config.honestModeBanner,
          datapack_id: dpId,
          datapack_name: config.datapackName,
          mcp_url: config.mode === 'cloud' ? config.cloudMcpUrl : 'local://node-sqlite',
          api_base_url: config.mode === 'cloud' ? config.cloudApiBaseUrl : 'local://api/v1'
        });
      }

      // Main Dashboard Overview Payload
      if (p === '/api/traillock/overview' && method === 'GET') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        if (!dpId) return sendJson(res, 404, { error: 'NO_DATAPACK', detail: 'Run npm run seed first or set MEKO_DATAPACK_ID.' });
        const describe = await meko.datapackDescribe({ datapack_id: dpId });
        const metrics = await meko.datapackMetrics({ datapack_id: dpId });
        const gaps = await meko.getQuestions({ datapack_id: dpId, state: 'all' });
        const usage = await meko.getUsage({ datapack_id: dpId });
        const artifacts = await meko.listArtifacts({ datapack_id: dpId, limit: 20 });
        const proposals = await domainStore.listProposals();
        const hitlLog = await domainStore.listHitlDecisions(30);
        return sendJson(res, 200, {
          mode: config.mode,
          domain_store_backend: domainStore.backend,
          banner: config.honestModeBanner,
          datapack: describe,
          metrics,
          agents: AGENT_PROFILES,
          gaps_summary: { counts: gaps.counts, open: gaps.open },
          proposals_summary: {
            pending: proposals.filter((x) => x.status === 'pending').length,
            promoted: proposals.filter((x) => x.status === 'promoted').length,
            kept_private: proposals.filter((x) => x.status === 'kept_private').length,
            dismissed: proposals.filter((x) => x.status === 'dismissed').length
          },
          artifacts_count: Array.isArray(artifacts) ? artifacts.length : (artifacts?.artifacts?.length ?? 0),
          usage_calls: usage.calls,
          usage_tools: usage.tools,
          benchmark: loadBenchmarkResults(),
          mcp_manifest: MCP_TOOLS_MANIFEST,
          hitl_log: hitlLog
        });
      }

      // Real Meko-compatible REST /api/v1 envelope routes
      if (p === '/api/v1/datapacks' && method === 'GET') {
        return sendJson(res, 200, { data: await meko.datapackList(), error: null });
      }
      const metricsMatch = p.match(/^\/api\/v1\/datapacks\/([^/]+)\/metrics$/);
      if (metricsMatch && method === 'GET') {
        const dpId = decodeURIComponent(metricsMatch[1]);
        return sendJson(res, 200, { data: await meko.datapackMetrics({ datapack_id: dpId }), error: null });
      }

      if (p === '/api/traillock/memory-map' && method === 'GET') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        const q = url.searchParams.get('q') || '';
        return sendJson(res, 200, await meko.getMemoryMap({ datapack_id: dpId, q }));
      }

      if (p === '/api/traillock/memories' && method === 'GET') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        const scope = url.searchParams.get('scope') || 'all';
        const q = url.searchParams.get('q') || '';
        if (scope === 'promoted') return sendJson(res, 200, await meko.memoryGetAll({ datapack_id: dpId, promoted: true, q, limit: 80 }));
        return sendJson(res, 200, await meko.memoryGetAll({ datapack_id: dpId, promoted: false, scope: scope === 'learnings' ? 'learnings' : 'memories', q, limit: 80 }));
      }

      if (p === '/api/traillock/proposals' && method === 'GET') {
        const rows = await domainStore.listProposals();
        return sendJson(res, 200, { proposals: rows });
      }

      const propMatch = p.match(/^\/api\/traillock\/proposals\/([^/]+)\/review$/);
      if (propMatch && method === 'POST') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        const body = await readBody(req);
        const result = await orch.reviewProposal({
          datapackId: dpId,
          proposalId: decodeURIComponent(propMatch[1]),
          action: body.action,
          reviewer: body.reviewer || 'security_lead',
          note: body.note || ''
        });
        return sendJson(res, result.error ? 400 : 200, result);
      }

      if (p === '/api/traillock/gaps' && method === 'GET') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        const state = url.searchParams.get('state') || 'all';
        return sendJson(res, 200, await meko.getQuestions({ datapack_id: dpId, state }));
      }

      if (p === '/api/traillock/gaps/teach' && method === 'POST') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        const body = await readBody(req);
        const result = await meko.teachQuestion({ datapack_id: dpId, key: body.key, text: body.text, actor: body.actor || 'security_lead' });
        return sendJson(res, result.error ? 400 : 200, result);
      }

      if (p === '/api/traillock/gaps/mark' && method === 'POST') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        const body = await readBody(req);
        const result = await meko.markQuestion({ datapack_id: dpId, key: body.key, state: body.state, actor: body.actor || 'security_lead', rationale: body.rationale || '' });
        return sendJson(res, result.error ? 400 : 200, result);
      }

      if (p === '/api/traillock/traces' && method === 'GET') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        const usage = await meko.getUsage({ datapack_id: dpId });
        const convs = await meko.conversationList({ datapack_id: dpId, limit: 20 });
        return sendJson(res, 200, { usage, conversations: convs.conversations || [] });
      }

      const convMatch = p.match(/^\/api\/traillock\/conversations\/([^/]+)$/);
      if (convMatch && method === 'GET') {
        const conv = await meko.conversationGet({ conversation_id: decodeURIComponent(convMatch[1]), include_messages: true });
        return sendJson(res, conv.error ? 404 : 200, conv);
      }

      const callMatch = p.match(/^\/api\/traillock\/calls\/(\d+)$/);
      if (callMatch && method === 'GET') {
        const call = await meko.getCallById(callMatch[1]);
        return sendJson(res, call.error ? 404 : 200, call);
      }

      if (p === '/api/traillock/artifacts' && method === 'GET') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        return sendJson(res, 200, { artifacts: await meko.listArtifacts({ datapack_id: dpId, limit: 30 }) });
      }

      const artMatch = p.match(/^\/api\/traillock\/artifacts\/([^/]+)$/);
      if (artMatch && method === 'GET') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        const art = await meko.artifactGet({ datapack_id: dpId, artifact_id: decodeURIComponent(artMatch[1]) });
        if (art.error) return sendJson(res, 404, art);
        let decoded = null;
        try { decoded = JSON.parse(Buffer.from(art.content_base64, 'base64').toString('utf8')); } catch { decoded = null; }
        return sendJson(res, 200, { ...art, decoded_json: decoded });
      }

      if (p === '/api/traillock/simulate' && method === 'POST') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        const body = await readBody(req);
        const sim = await orch.simulateLiveEvent({ datapackId: dpId, scenario: body.scenario || 'asn20473_wave2' });
        return sendJson(res, 200, sim);
      }

      if (p === '/api/traillock/search' && method === 'POST') {
        const dpId = await resolveDefaultDatapackId(meko, config);
        const body = await readBody(req);
        const out = await meko.contextSearch({
          datapack_id: dpId,
          query: String(body.query || ''),
          agent_id: body.agent_id || 'meko_web_ui',
          limit: 6
        });
        return sendJson(res, out.error ? 400 : 200, out);
      }

      if (p === '/api/traillock/schema' && method === 'GET') {
        const sqlPath = path.join(APP_ROOT, 'sql', 'yugabyte_schema.sql');
        return sendJson(res, 200, { sql: fs.readFileSync(sqlPath, 'utf8') });
      }

      // Static files from public/
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
      const fullPath = path.resolve(publicDir, rel);
      if (!fullPath.startsWith(publicDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        return sendJson(res, 404, { error: 'NOT_FOUND', path: p });
      }
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    } catch (err) {
      sendJson(res, 500, { error: 'INTERNAL_ERROR', detail: err.message });
    }
  });

  server.on('close', () => {
    void domainStore.close().catch(() => {});
    meko.close();
  });
  return { server, meko, domainStore, orchestrator: orch };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const config = loadConfig();
  const { server } = createServer(config);
  server.listen(config.port, config.host, () => {
    console.log(`TrailLock Control Room listening on http://${config.host}:${config.port}`);
    console.log(`Mode: ${config.mode.toUpperCase()} — ${config.honestModeBanner}`);
  });
}
