import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../src/config.mjs';
import { MekoClient, parseMcpResponse } from '../src/meko_client.mjs';
import { mekoFuseScore, normalizeConversationId } from '../src/meko_local_engine.mjs';
import { generateDataset } from '../src/dataset_generator.mjs';
import { TrailLockDomainStore } from '../src/domain_store.mjs';
import { TrailLockOrchestrator } from '../src/orchestrator.mjs';
import { createServer } from '../src/server.mjs';

function makeLocal() {
  const cfg = loadConfig({ mode: 'local', localDbPath: ':memory:', keepCallContents: true });
  return new MekoClient(cfg);
}

test('Meko fusion score formula matches src/meko/context_engine/src/scoring.ts', () => {
  assert.equal(mekoFuseScore(0.8, 0, 0), 0.8);
  assert.ok(Math.abs(mekoFuseScore(0.8, 0.6, 0) - 0.7) < 1e-6);
  assert.ok(Math.abs(mekoFuseScore(0.8, 0.6, 0.5) - Math.min(1, 1.9 / 2.5)) < 1e-6);
  assert.equal(mekoFuseScore(0.95, 0.95, 0.95), 1);
});

test('Conversation IDs follow Meko Cloud deterministic 32-hex SHA-256 rule', () => {
  const a = normalizeConversationId('traillock:login:acct_0001:w1');
  const b = normalizeConversationId('traillock:login:acct_0001:w1');
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.equal(normalizeConversationId('550e8400-e29b-41d4-a716-446655440000'), '550e8400e29b41d4a716446655440000');
});

test('memory_promote moves learnings -> promoted_memories + KB chunk and refuses keep_as_memory', async () => {
  const meko = makeLocal();
  const dp = await meko.datapackCreate({ name: 'test-promote-dp' });
  const dpId = dp.datapack_id;

  const learning = await meko.memoryAdd({
    datapack_id: dpId,
    agent_id: 'login-signal-agent',
    text: 'Observed AS20473 fp_wd81c2 rotating proxy credential stuffing burst across 4 accounts.'
  });
  const kept = await meko.memoryAdd({
    datapack_id: dpId,
    agent_id: 'support-analyst-agent',
    text: 'Single-account VIP hunch kept private pending corroboration.'
  });
  const learningId = learning.results[0].id;
  const keptId = kept.results[0].id;

  const keepRes = await meko.keepAsMemory({ datapack_id: dpId, memory_ids: [keptId] });
  assert.deepEqual(keepRes.kept_ids, [keptId]);

  const prom = await meko.memoryPromote({ datapack_id: dpId, memory_ids: [learningId, keptId, learningId] });
  assert.deepEqual(prom.inserted_ids, [learningId]);
  assert.deepEqual(prom.not_found_ids, [keptId]); // Real Meko rule: kept memories are NOT promoted!
  assert.equal(prom.kb_chunk_ids.length, 1);

  const promotedList = await meko.memoryGetAll({ datapack_id: dpId, promoted: true });
  assert.equal(promotedList.total, 1);
  assert.ok(promotedList.promoted_memories[0].promoted_to_kb_at);

  const kbHit = await meko.kbSearch({ datapack_id: dpId, query: 'AS20473 fp_wd81c2 proxy stuffing' });
  assert.ok(kbHit.count >= 1);
  assert.equal(kbHit.results[0].metadata_filters.source, 'memory');
  meko.close();
});

test('Context Gaps flags empty searches and human Teach closes gap via memory_add', async () => {
  const meko = makeLocal();
  const dp = await meko.datapackCreate({ name: 'test-gaps-dp' });
  const dpId = dp.datapack_id;

  const miss = await meko.contextSearch({
    datapack_id: dpId,
    query: 'ctap2_pin_bypass fido_downgrade_loop AS51847',
    agent_id: 'login-signal-agent'
  });
  assert.equal(miss.results.memory.length, 0);
  assert.equal(miss.results.knowledge_base.length, 0);

  let gaps = await meko.getQuestions({ datapack_id: dpId, state: 'open' });
  assert.equal(gaps.open.empty, 1);
  const qKey = gaps.questions[0].key;

  const taught = await meko.teachQuestion({
    datapack_id: dpId,
    key: qKey,
    text: 'For ctap2_pin_bypass fido_downgrade_loop on AS51847, force hardware FIDO2 re-attestation and hold payouts 48h.'
  });
  assert.equal(taught.state, 'taught');

  gaps = await meko.getQuestions({ datapack_id: dpId, state: 'open' });
  assert.equal(gaps.counts.open, 0);
  assert.equal(gaps.counts.taught, 1);

  const retry = await meko.contextSearch({
    datapack_id: dpId,
    query: 'ctap2_pin_bypass fido_downgrade_loop AS51847',
    agent_id: 'support-analyst-agent'
  });
  assert.ok(retry.results.memory.length >= 1);
  meko.close();
});

test('artifact_put deduplicates identical payloads by SHA-256 and returns inline base64', async () => {
  const meko = makeLocal();
  const dp = await meko.datapackCreate({ name: 'test-art-dp' });
  const b64 = Buffer.from(JSON.stringify({ sig: 'AS20473|fp_wd81c2', agents: 2 })).toString('base64');

  const a1 = await meko.artifactPut({
    datapack_id: dp.datapack_id,
    filename: 'evidence_1.json',
    content_type: 'application/json',
    content_base64: b64
  });
  const a2 = await meko.artifactPut({
    datapack_id: dp.datapack_id,
    filename: 'evidence_dup.json',
    content_type: 'application/json',
    content_base64: b64
  });
  assert.equal(a1.artifact_id, a2.artifact_id);
  assert.equal(a2.deduplicated, true);

  const fetched = await meko.artifactGet({ datapack_id: dp.datapack_id, artifact_id: a1.artifact_id });
  assert.equal(fetched.content_base64, b64);
  meko.close();
});

test('Cloud MCP adapter sends authentic JSON-RPC POST headers and refuses filters', async () => {
  let captured = null;
  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    captured = {
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      accept: req.headers.accept,
      client: req.headers['x-meko-client'],
      body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: captured.body.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ results: { memory: [], knowledge_base: [] }, token_savings: { tokens_sent: 0, tokens_saved: 10000 } }) }]
      }
    }));
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const { port } = mockServer.address();

  const cfg = loadConfig({
    mode: 'cloud',
    cloudMcpUrl: `http://127.0.0.1:${port}/mcp`,
    cloudApiKey: 'meko_test_key_placeholder'
  });
  const client = new MekoClient(cfg);

  const filtered = await client.contextSearch({ datapack_id: 'dp-1', query: 'x', filters: { end_user_id: 'u1' } });
  assert.equal(filtered.error, 'filters_not_supported');

  const ok = await client.contextSearch({ datapack_id: 'dp-1', query: 'AS20473', agent_id: 'login-signal-agent' });
  assert.equal(ok.token_savings.tokens_saved, 10000);
  assert.equal(captured.auth, 'Bearer meko_test_key_placeholder');
  assert.equal(captured.client, 'traillock');
  assert.equal(captured.body.method, 'tools/call');
  assert.equal(captured.body.params.name, 'context_search');
  assert.ok(captured.accept.includes('application/json') && captured.accept.includes('text/event-stream'));

  await new Promise((r) => mockServer.close(r));
});

test('End-to-end deterministic benchmark beats baseline on tokens, recall, and false positives', async () => {
  const { accounts, events, runbooks } = generateDataset({ totalEvents: 600, accountCount: 120, seed: 99 });
  const meko = makeLocal();
  const orch = new TrailLockOrchestrator(meko);
  const dpId = await orch.ensureDatapack('test-bench-dp', runbooks);
  const desc = await meko.datapackDescribe({ datapack_id: dpId });

  const base = orch.runBaselineSiloed({ accounts, events, runbookChunkCount: desc.knowledge_chunk_count });
  const shared = await orch.runMekoShared({ datapackId: dpId, accounts, events, autoPromoteApprovedSeed: true, persistAllVerdicts: false });

  assert.ok(shared.tokens_sent_total < base.tokens_sent_total * 0.15, 'Meko must slash stream tokens by >85%');
  assert.ok(shared.recall_pct > base.recall_pct, 'Meko shared memory must beat siloed recall');
  assert.ok(shared.false_positive_blocks <= base.false_positive_blocks, 'Meko must not increase false positives');
  assert.ok(shared.artifacts_created >= 1, 'Multi-agent corroboration must attach SHA-256 artifacts');
  meko.close();
});

test('MEKO_MODE=cloud parses Streamable HTTP text/event-stream (SSE) responses cleanly', async () => {
  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (body.method === 'initialize') {
      res.end(
        `: keepalive\n\n` +
        `event: message\n` +
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { serverInfo: { name: 'MekoCloudSSE', version: '2.0.0' } } })}\n\n`
      );
      return;
    }
    const toolPayload = {
      results: { memory: [{ id: 'mem_sse_1', memory: 'AS20473 rotating proxy', score: 0.91 }], knowledge_base: [] },
      token_savings: { tokens_sent: 200, tokens_saved: 9800, tokens_if_raw: 10000, saved_pct: 98 }
    };
    res.end(
      `event: progress\n` +
      `data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n` +
      `event: message\n` +
      `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(toolPayload) }] } })}\n\n`
    );
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const { port } = mockServer.address();

  const cfg = loadConfig({
    mode: 'cloud',
    cloudMcpUrl: `http://127.0.0.1:${port}/mcp`,
    cloudApiKey: 'meko_sse_test_key',
    domainDbPath: ':memory:'
  });
  const client = new MekoClient(cfg);

  const check = await client.verifyCloudConnection();
  assert.equal(check.ok, true);
  assert.equal(check.mode, 'cloud');
  assert.equal(check.serverInfo.name, 'MekoCloudSSE');

  const search = await client.contextSearch({ datapack_id: 'dp-sse', query: 'AS20473', agent_id: 'login-signal-agent' });
  assert.equal(search.results.memory[0].id, 'mem_sse_1');
  assert.equal(search.token_savings.saved_pct, 98);
  assert.equal(typeof parseMcpResponse, 'function');

  await new Promise((r) => mockServer.close(r));
});

test('MEKO_MODE=cloud HITL reviewProposal() and Control Room APIs succeed without meko.db', async () => {
  const callsSeen = [];
  const mockCloud = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/mcp' && req.method === 'POST') {
      const body = JSON.parse(raw);
      const tool = body.params?.name;
      callsSeen.push(tool);
      let payload = {};
      if (tool === 'memory_promote') {
        payload = { inserted_ids: body.params.arguments.memory_ids, kb_chunk_ids: ['kb_cloud_promoted_1'] };
      } else if (tool === 'datapack_describe') {
        payload = { datapack_id: 'dp-cloud-1', datapack_name: 'traillock-ato-defense', memory_count: 12, collective_memory_count: 3, knowledge_chunk_count: 24, conversation_count: 8 };
      } else if (tool === 'datapack_list') {
        payload = [{ datapack_id: 'dp-cloud-1', datapack_name: 'traillock-ato-defense' }];
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } })}\n\n`);
      return;
    }
    if (req.url === '/api/v1/keep-as-memory' && req.method === 'POST') {
      const body = JSON.parse(raw);
      callsSeen.push('REST:/keep-as-memory');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { kept_ids: body.memory_ids }, error: null }));
      return;
    }
    if (req.url.startsWith('/api/v1/datapacks/dp-cloud-1/metrics')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { context_efficiency: { saved_pct: 91.5 }, context_relevance: { relevant_pct: 80.0 } }, error: null }));
      return;
    }
    if (req.url.startsWith('/api/v1/datapacks/dp-cloud-1/questions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { counts: { open: 1, taught: 0, dismissed: 0 }, open: { empty: 1, weak: 0 }, questions: [] }, error: null }));
      return;
    }
    if (req.url.startsWith('/api/v1/datapacks/dp-cloud-1/usage')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { calls: [], tools: {} }, error: null }));
      return;
    }
    if (req.url.startsWith('/api/v1/datapacks/dp-cloud-1/artifacts')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [], error: null }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 404, message: 'not found' } }));
  });
  await new Promise((r) => mockCloud.listen(0, '127.0.0.1', r));
  const { port: cloudPort } = mockCloud.address();

  const cfg = loadConfig({
    mode: 'cloud',
    cloudMcpUrl: `http://127.0.0.1:${cloudPort}/mcp`,
    cloudApiBaseUrl: `http://127.0.0.1:${cloudPort}/api/v1`,
    cloudApiKey: 'meko_cloud_test_key',
    datapackId: 'dp-cloud-1',
    domainDbPath: ':memory:'
  });

  const { server, meko, domainStore, orchestrator } = createServer(cfg);
  assert.equal(meko.db, null, 'Cloud mode must have meko.db === null');
  assert.equal(domainStore instanceof TrailLockDomainStore, true);

  await domainStore.upsertProposal({
    proposal_id: 'prop_cloud_1',
    datapack_id: 'dp-cloud-1',
    memory_id: 'mem_cloud_1',
    source_agent_id: 'login-signal-agent',
    conversation_id: 'conv_cloud_1',
    campaign_signature: 'AS20473|fp_wd81c2',
    proposed_text: 'Cloud corroborated ATO signature.',
    corroboration_count: 3,
    supporting_agents: ['login-signal-agent', 'device-risk-agent'],
    artifact_sha256: 'a'.repeat(64),
    poisoning_risk: 0.18
  });

  await domainStore.upsertProposal({
    proposal_id: 'prop_cloud_2',
    datapack_id: 'dp-cloud-1',
    memory_id: 'mem_cloud_2',
    source_agent_id: 'support-analyst-agent',
    conversation_id: 'conv_cloud_2',
    campaign_signature: 'AS1239|fp_vip_hotel',
    proposed_text: 'Benign VIP hotel Wi-Fi pattern to keep private.',
    corroboration_count: 2,
    supporting_agents: ['support-analyst-agent', 'login-signal-agent'],
    artifact_sha256: null,
    poisoning_risk: 0.65
  });

  // Direct orchestrator.reviewProposal() in cloud mode
  const approved = await orchestrator.reviewProposal({
    datapackId: 'dp-cloud-1',
    proposalId: 'prop_cloud_1',
    action: 'approve_promote',
    reviewer: 'cloud_sec_lead',
    note: 'Verified in cloud mode'
  });
  assert.equal(approved.status, 'promoted');
  assert.equal(approved.meko_tool_called, 'memory_promote');
  assert.ok(callsSeen.includes('memory_promote'));

  // HTTP server routes in cloud mode: /api/traillock/overview, /api/traillock/proposals, and POST review
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port: appPort } = server.address();

  const ovRes = await fetch(`http://127.0.0.1:${appPort}/api/traillock/overview`);
  assert.equal(ovRes.status, 200);
  const ov = await ovRes.json();
  assert.equal(ov.mode, 'cloud');
  assert.equal(ov.proposals_summary.promoted, 1);
  assert.equal(ov.proposals_summary.pending, 1);
  assert.equal(ov.hitl_log.length, 1);

  const propListRes = await fetch(`http://127.0.0.1:${appPort}/api/traillock/proposals`);
  assert.equal(propListRes.status, 200);
  const propList = await propListRes.json();
  assert.equal(propList.proposals.length, 2);

  const keepRes = await fetch(`http://127.0.0.1:${appPort}/api/traillock/proposals/prop_cloud_2/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'keep_private', reviewer: 'cloud_sec_lead', note: 'VIP travel lookalike' })
  });
  assert.equal(keepRes.status, 200);
  const kept = await keepRes.json();
  assert.equal(kept.status, 'kept_private');
  assert.ok(callsSeen.includes('REST:/keep-as-memory'));

  await new Promise((r) => server.close(r));
  await new Promise((r) => mockCloud.close(r));
});
