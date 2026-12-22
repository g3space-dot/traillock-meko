import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT, loadConfig } from '../src/config.mjs';
import { MekoClient } from '../src/meko_client.mjs';
import { generateDataset } from '../src/dataset_generator.mjs';
import { TrailLockOrchestrator } from '../src/orchestrator.mjs';

async function main() {
  const benchDir = path.join(APP_ROOT, 'benchmarks');
  fs.mkdirSync(benchDir, { recursive: true });
  const tStart = performance.now();

  const { accounts, events, campaigns, runbooks } = generateDataset({
    totalEvents: 1500,
    accountCount: 240,
    seed: 20261223
  });

  // Run isolated in-memory Meko Local Fidelity store for pure reproducible benchmark.
  const config = loadConfig({ mode: 'local', localDbPath: ':memory:', keepCallContents: false });
  const meko = new MekoClient(config);
  const orch = new TrailLockOrchestrator(meko);
  const datapackId = await orch.ensureDatapack('traillock-benchmark', runbooks);
  const dpDescBefore = await meko.datapackDescribe({ datapack_id: datapackId });

  const baseline = orch.runBaselineSiloed({
    accounts,
    events,
    runbookChunkCount: dpDescBefore.knowledge_chunk_count
  });

  const shared = await orch.runMekoShared({
    datapackId,
    accounts,
    events,
    autoPromoteApprovedSeed: true,
    persistAllVerdicts: false
  });

  const dpDescAfter = await meko.datapackDescribe({ datapack_id: datapackId });
  const dpMetrics = await meko.datapackMetrics({ datapack_id: datapackId });
  const gaps = await meko.getQuestions({ datapack_id: datapackId, state: 'all' });

  const tokenReductionPct = Number(
    (((baseline.tokens_sent_total - shared.tokens_sent_total) / Math.max(1, baseline.tokens_sent_total)) * 100).toFixed(1)
  );
  const fpReductionPct = baseline.false_positive_blocks > 0
    ? Number((((baseline.false_positive_blocks - shared.false_positive_blocks) / baseline.false_positive_blocks) * 100).toFixed(1))
    : 0;
  const elapsedMs = Math.round(performance.now() - tStart);

  // Strip bulky per-event baseline verdict array before writing results.json
  const { verdicts: _omit, ...baselineSummary } = baseline;

  const result = {
    generated_at: new Date().toISOString(),
    harness: 'traillock-benchmark-v1',
    execution_mode: 'local_fidelity_node_sqlite',
    disclosure: 'Measured deterministically in Local Fidelity Mode (node:sqlite + offline 384-dim hybrid embeddings + exact Meko token_savings formula). No live LLM API fees or Meko Cloud calls were used.',
    dataset: {
      seed: 20261223,
      total_events: events.length,
      accounts: accounts.length,
      campaigns: campaigns.length,
      attack_events: events.filter((e) => e.is_attack).length,
      benign_lookalikes: events.filter((e) => e.payload?.benign_lookalike).length,
      routine_events: events.filter((e) => !e.is_attack && !e.payload?.benign_lookalike).length,
      initial_kb_chunks: dpDescBefore.knowledge_chunk_count
    },
    baseline_silo: baselineSummary,
    meko_shared: shared,
    deltas: {
      stream_tokens_reduced_pct: tokenReductionPct,
      stream_tokens_saved_total: baseline.tokens_sent_total - shared.tokens_sent_total,
      meko_context_search_saved_pct: dpMetrics.context_efficiency?.saved_pct || 0,
      recall_gain_pp: Number((shared.recall_pct - baseline.recall_pct).toFixed(1)),
      precision_gain_pp: Number((shared.precision_pct - baseline.precision_pct).toFixed(1)),
      f1_gain_pp: Number((shared.f1_pct - baseline.f1_pct).toFixed(1)),
      false_positive_blocks_delta: shared.false_positive_blocks - baseline.false_positive_blocks,
      false_positive_reduction_pct: fpReductionPct,
      steps_to_block_delta: Number((shared.mean_steps_to_block - baseline.mean_steps_to_block).toFixed(2)),
      wave2_recall_gain_pp: Number((shared.wave_recall.wave_2_pct - baseline.wave_recall.wave_2_pct).toFixed(1)),
      wave3_recall_gain_pp: Number((shared.wave_recall.wave_3_pct - baseline.wave_recall.wave_3_pct).toFixed(1))
    },
    datapack_after: {
      memory_count: dpDescAfter.memory_count,
      learnings_count: dpDescAfter.learnings_count,
      collective_memory_count: dpDescAfter.collective_memory_count,
      knowledge_chunk_count: dpDescAfter.knowledge_chunk_count,
      conversation_count: dpDescAfter.conversation_count,
      context_relevance_pct: dpMetrics.context_relevance?.relevant_pct || 0,
      score_bands: {
        high: dpMetrics.context_relevance?.high || 0,
        mid: dpMetrics.context_relevance?.mid || 0,
        low: dpMetrics.context_relevance?.low || 0
      },
      context_gaps_unique: gaps.counts.open + gaps.counts.dismissed + gaps.counts.taught,
      context_gaps_open: gaps.open
    },
    elapsed_ms: elapsedMs
  };

  const outPath = path.join(benchDir, 'results.json');
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
  meko.close();

  console.log('=== TrailLock Benchmark (1,500 events, 240 accounts, seed 20261223) ===');
  console.log(`Baseline Siloed   : tokens=${baseline.tokens_sent_total.toLocaleString()} (${baseline.tokens_sent_per_event}/ev) | recall=${baseline.recall_pct}% | precision=${baseline.precision_pct}% | F1=${baseline.f1_pct}% | FP=${baseline.false_positive_blocks} (lookalikes=${baseline.lookalike_false_positives}) | steps=${baseline.mean_steps_to_block}`);
  console.log(`Meko Shared Memory: tokens=${shared.tokens_sent_total.toLocaleString()} (${shared.tokens_sent_per_event}/ev) | recall=${shared.recall_pct}% | precision=${shared.precision_pct}% | F1=${shared.f1_pct}% | FP=${shared.false_positive_blocks} (lookalikes=${shared.lookalike_false_positives}) | steps=${shared.mean_steps_to_block}`);
  console.log(`Stream Token Drop : ${tokenReductionPct}% | Meko Search Saved: ${dpMetrics.context_efficiency?.saved_pct}% | Relevance(>=0.5): ${dpMetrics.context_relevance?.relevant_pct}%`);
  console.log(`Wave Recall (B->M): W1 ${baseline.wave_recall.wave_1_pct}%->${shared.wave_recall.wave_1_pct}% | W2 ${baseline.wave_recall.wave_2_pct}%->${shared.wave_recall.wave_2_pct}% | W3 ${baseline.wave_recall.wave_3_pct}%->${shared.wave_recall.wave_3_pct}%`);
  console.log(`Gaps Surfaced     : ${result.datapack_after.context_gaps_unique} unique (${gaps.open.empty} empty, ${gaps.open.weak} weak <0.75) | Artifacts: ${shared.artifacts_created} | Promoted: ${shared.promoted_signatures}`);
  console.log(`Saved             : ${outPath} (${elapsedMs} ms)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
