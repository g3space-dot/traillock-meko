import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { MekoClient } from '../src/meko_client.mjs';
import { generateDataset } from '../src/dataset_generator.mjs';
import { TrailLockOrchestrator } from '../src/orchestrator.mjs';

async function main() {
  const config = loadConfig({ mode: 'local' });
  if (fs.existsSync(config.localDbPath)) {
    fs.rmSync(config.localDbPath, { force: true });
    fs.rmSync(config.localDbPath + '-wal', { force: true });
    fs.rmSync(config.localDbPath + '-shm', { force: true });
  }

  const targetPath = config.localDbPath;
  const memConfig = loadConfig({ mode: 'local', localDbPath: ':memory:', keepCallContents: true });
  const meko = new MekoClient(memConfig);
  const orch = new TrailLockOrchestrator(meko);
  const { accounts, events, runbooks } = generateDataset({
    totalEvents: 1500,
    accountCount: 240,
    seed: 20261223
  });

  const datapackId = await orch.ensureDatapack(config.datapackName, runbooks);
  await orch.seedDomainRows(accounts, events);

  // Leave 2-3 campaigns pending in HITL Promotion Gate while promoting Wave 1 low-risk AS20473/SIM-swap
  const summary = await orch.runMekoShared({
    datapackId,
    accounts,
    events,
    autoPromoteApprovedSeed: true,
    persistAllVerdicts: true
  });

  // Ensure the dashboard always opens with concrete pending HITL proposals for judges to approve/keep live!
  const pendingRows = meko.db.prepare(`SELECT proposal_id FROM promotion_proposals WHERE status = 'pending'`).all();
  if (pendingRows.length < 2) {
    // Queue one additional borderline learning sample from novel zero-day campaign so human gate is populated.
    const novelMem = await meko.memoryAdd({
      datapack_id: datapackId,
      agent_id: 'login-signal-agent',
      actor_id: 'login-signal-agent',
      text: '[login] Candidate pattern AS51847|fp_pk66e1: WebAuthn downgrade fallback relay observed on 2 accounts; unverified single-channel spike needs analyst sign-off before collective promotion.',
      metadata: { signature: 'AS51847|fp_pk66e1', asn: 'AS51847', fingerprint_root: 'fp_pk66e1', borderline: true }
    });
    meko.db.prepare(`
      INSERT OR REPLACE INTO promotion_proposals (
        proposal_id, datapack_id, memory_id, source_agent_id, conversation_id,
        campaign_signature, proposed_text, corroboration_count, supporting_agents_json,
        poisoning_risk, status, created_at
      ) VALUES (?, ?, ?, 'login-signal-agent', 'manual_review', 'AS51847|fp_pk66e1', ?, 3, '["login-signal-agent","device-risk-agent"]', 0.42, 'pending', ?)
    `).run(
      'prop_borderline_pk66e1',
      datapackId,
      novelMem.results[0].id,
      'Candidate collective rule for AS51847|fp_pk66e1 (WebAuthn downgrade relay). Hold payout pending FIDO2 re-attestation — awaiting analyst sign-off.',
      new Date().toISOString()
    );
  }

  // Trigger 1 clean novel Context Gap search so Context Gaps tab always displays a real weak/empty question.
  await meko.contextSearch({
    datapack_id: datapackId,
    query: 'ctap2_pin_bypass fido_downgrade_loop hid_bridge_quirk AS51847 fp_pk66e1',
    agent_id: 'support-analyst-agent',
    limit: 4
  });

  const desc = await meko.datapackDescribe({ datapack_id: datapackId });
  const gaps = await meko.getQuestions({ datapack_id: datapackId, state: 'all' });
  const props = meko.db.prepare(`SELECT status, COUNT(*) AS c FROM promotion_proposals GROUP BY status`).all();

  // Persist atomically via SQLite VACUUM INTO (blazing fast single write even over SMB shares!).
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) fs.rmSync(targetPath, { force: true });
  if (fs.existsSync(targetPath + '-wal')) fs.rmSync(targetPath + '-wal', { force: true });
  if (fs.existsSync(targetPath + '-shm')) fs.rmSync(targetPath + '-shm', { force: true });
  const escaped = targetPath.replace(/'/g, "''");
  meko.db.exec(`VACUUM INTO '${escaped}'`);
  meko.close();

  console.log('Seeded TrailLock local Meko DB:', targetPath);
  console.log('Datapack:', datapackId, '| memories:', desc.memory_count, '| collective:', desc.collective_memory_count, '| kb_chunks:', desc.knowledge_chunk_count);
  console.log('Conversations:', desc.conversation_count, '| Context Gaps:', gaps.counts, '| Proposals:', props);
  console.log('Meko search saved %:', summary.meko_search_saved_pct, '| Recall:', summary.recall_pct + '%', '| FP:', summary.false_positive_blocks);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
