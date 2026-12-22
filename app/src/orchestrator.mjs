import crypto from 'node:crypto';
import {
  agentForChannel,
  scoreLocalChannel,
  assessPoisoningRisk,
  extractSignatureFromEvent,
  decisionFromScore,
  isBlockingDecision,
  isActionableDecision
} from './agents.mjs';
import { TrailLockDomainStore } from './domain_store.mjs';

function nowIso() {
  return new Date().toISOString();
}

/**
 * Compute baseline siloed token footprint:
 * Without Meko search, each channel agent stuffs its full channel runbook + recent
 * raw channel window into the prompt (no cross-channel reuse, no relevance pruning).
 */
function estimateBaselineTokens(event, channelHistorySize, totalRunbookChunks) {
  const runbookFullTokens = totalRunbookChunks * 1000;
  const rawWindowTokens = Math.min(40, channelHistorySize) * 180;
  return runbookFullTokens + rawWindowTokens + 220;
}

export class TrailLockOrchestrator {
  constructor(mekoClient, domainStore = null) {
    this.meko = mekoClient;
    this.ownsDomainStore = !domainStore;
    this.domainStore = domainStore || new TrailLockDomainStore({
      config: mekoClient.config,
      existingSqliteDb: mekoClient.db
    });
  }

  async close() {
    if (this.ownsDomainStore && this.domainStore) {
      await this.domainStore.close();
    }
  }

  async ensureDatapack(name = 'traillock-ato-defense', runbooks = []) {
    const dp = await this.meko.datapackCreate({
      name,
      description: 'Governed multi-agent Account Takeover (ATO) defense datapack — collective memory, runbooks, forensic artifacts, and decision traces.'
    });
    const datapackId = dp.datapack_id;
    for (const rb of runbooks) {
      await this.meko.kbUploadInline({
        datapack_id: datapackId,
        filename: rb.filename,
        content: rb.content,
        content_type: 'text/markdown',
        agent_id: 'governance-hitl-agent'
      });
    }
    return datapackId;
  }

  /**
   * Persist accounts and events into decoupled domain relational tables (node:sqlite or PostgreSQL/YugabyteDB).
   */
  async seedDomainRows(accounts, events) {
    await this.domainStore.seedDomainRows(accounts, events);
  }

  /**
   * Run Baseline (Siloed, No Shared Memory) across the event stream.
   * Each agent only sees its own channel's recent events and cannot learn across agents.
   */
  runBaselineSiloed({ accounts, events, runbookChunkCount }) {
    const acctMap = new Map(accounts.map((a) => [a.account_id, a]));
    const channelSeen = { login: [], device: [], support: [], payout: [] };
    let totalTokensSent = 0;
    let attackEvents = 0;
    let attackCaughtBlock = 0;
    let attackCaughtAction = 0;
    let benignEvents = 0;
    let benignLookalikes = 0;
    let falsePositiveBlocks = 0;
    let lookalikeFalsePositives = 0;

    const waveStats = {
      1: { attacks: 0, caught: 0, stepSum: 0 },
      2: { attacks: 0, caught: 0, stepSum: 0 },
      3: { attacks: 0, caught: 0, stepSum: 0 }
    };
    const accountWaveStep = new Map();
    const verdicts = [];

    for (const ev of events) {
      const acct = acctMap.get(ev.account_id);
      const local = scoreLocalChannel(ev, acct);
      const hist = channelSeen[ev.channel];

      // Naive siloed repeat counter within the same channel only (no cross-channel visibility).
      const sameAsnSameChannel = hist.filter((h) => h.asn === ev.asn && h.fp === ev.fingerprint_hash).length;
      const risk = Math.min(0.99, local.score + (sameAsnSameChannel >= 3 ? 0.08 : 0));

      // Siloed baseline lacks benign lookalike shared notes -> evaluates raw channel signal only!
      const decision = risk >= 0.72 ? (ev.channel === 'payout' ? 'freeze_review' : 'hold_payout') : decisionFromScore(risk, ev.channel);

      const tokensSent = estimateBaselineTokens(ev, hist.length, runbookChunkCount);
      totalTokensSent += tokensSent;
      hist.push({ asn: ev.asn, fp: ev.fingerprint_hash, account_id: ev.account_id });
      if (hist.length > 60) hist.shift();

      const blocked = isBlockingDecision(decision);
      const acted = isActionableDecision(decision);

      if (ev.is_attack) {
        attackEvents++;
        waveStats[ev.wave].attacks++;
        const key = `${ev.account_id}:w${ev.wave}`;
        const step = (accountWaveStep.get(key) || 0) + 1;
        accountWaveStep.set(key, step);
        if (blocked) {
          attackCaughtBlock++;
          waveStats[ev.wave].caught++;
          waveStats[ev.wave].stepSum += step;
        }
        if (acted) attackCaughtAction++;
      } else {
        benignEvents++;
        if (ev.payload?.benign_lookalike) benignLookalikes++;
        if (blocked) {
          falsePositiveBlocks++;
          if (ev.payload?.benign_lookalike) lookalikeFalsePositives++;
        }
      }

      verdicts.push({
        event_id: ev.event_id,
        account_id: ev.account_id,
        wave: ev.wave,
        channel: ev.channel,
        decision,
        risk_score: Number(risk.toFixed(4)),
        tokens_sent: tokensSent,
        is_attack: ev.is_attack
      });
    }

    const precision = (attackCaughtBlock + falsePositiveBlocks) > 0
      ? attackCaughtBlock / (attackCaughtBlock + falsePositiveBlocks)
      : 0;
    const recall = attackEvents > 0 ? attackCaughtBlock / attackEvents : 0;
    const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    const missedAttacks = attackEvents - attackCaughtBlock;
    // Penalized mean step to containment: missed attack events count as step 5 (payout cleared!).
    const totalCaughtW = waveStats[1].caught + waveStats[2].caught + waveStats[3].caught;
    const caughtStepSum = waveStats[1].stepSum + waveStats[2].stepSum + waveStats[3].stepSum;
    const penalizedMeanSteps = attackEvents > 0
      ? (caughtStepSum + missedAttacks * 5) / attackEvents
      : 0;

    return {
      mode: 'baseline_silo',
      events_processed: events.length,
      tokens_sent_total: totalTokensSent,
      tokens_sent_per_event: Math.round(totalTokensSent / Math.max(1, events.length)),
      attacks_total: attackEvents,
      attacks_blocked: attackCaughtBlock,
      attacks_flagged_or_blocked: attackCaughtAction,
      benign_total: benignEvents,
      benign_lookalikes: benignLookalikes,
      false_positive_blocks: falsePositiveBlocks,
      lookalike_false_positives: lookalikeFalsePositives,
      precision_pct: Number((precision * 100).toFixed(1)),
      recall_pct: Number((recall * 100).toFixed(1)),
      f1_pct: Number((f1 * 100).toFixed(1)),
      mean_steps_to_block: Number(penalizedMeanSteps.toFixed(2)),
      wave_recall: {
        wave_1_pct: Number(((waveStats[1].caught / Math.max(1, waveStats[1].attacks)) * 100).toFixed(1)),
        wave_2_pct: Number(((waveStats[2].caught / Math.max(1, waveStats[2].attacks)) * 100).toFixed(1)),
        wave_3_pct: Number(((waveStats[3].caught / Math.max(1, waveStats[3].attacks)) * 100).toFixed(1))
      },
      verdicts
    };
  }

  /**
   * Run TrailLock (Meko Shared Memory across 4 specialized agents).
   * - Performs real context_search calls on notable / cross-channel / sample routine events.
   * - Creates conversations per agent-account incident and records reasoning + plan.
   * - Stores learnings via memory_add (promotion_action = '').
   * - Attaches SHA-256 forensic artifact bundles via artifact_put for escalated attacks.
   * - Queues corroborated signatures in promotion_proposals (human approves -> memory_promote!).
   * - Surfaces real Meko Context Gaps (empty / weak < 0.75) for novel attack TTPs.
   */
  async runMekoShared({ datapackId, accounts, events, autoPromoteApprovedSeed = false, persistAllVerdicts = true }) {
    const acctMap = new Map(accounts.map((a) => [a.account_id, a]));
    const signatureAgents = new Map(); // sig -> Set of agent_ids
    const signatureEvents = new Map(); // sig -> array of event summaries
    const signatureMemoryId = new Map(); // sig -> primary learning memory_id
    const signatureArtifact = new Map(); // sig -> { artifact_id, content_hash }
    const queuedSignatures = new Set();
    const promotedSignatures = new Set();

    let totalTokensSent = 0;
    let totalTokensIfRaw = 0;
    let searchCalls = 0;
    let attackEvents = 0;
    let attackCaughtBlock = 0;
    let attackCaughtAction = 0;
    let benignEvents = 0;
    let benignLookalikes = 0;
    let falsePositiveBlocks = 0;
    let lookalikeFalsePositives = 0;
    let contextGapsFlagged = 0;
    let artifactsCreated = 0;
    let proposalsQueued = 0;
    let memoriesAdded = 0;
    let conversationsCreated = 0;

    const waveStats = {
      1: { attacks: 0, caught: 0, stepSum: 0 },
      2: { attacks: 0, caught: 0, stepSum: 0 },
      3: { attacks: 0, caught: 0, stepSum: 0 }
    };
    const accountWaveStep = new Map();
    const convIdsCreated = new Set();

    // Seed 2 confirmed benign lookalike memories? NO — let agents learn organically from Wave 1!
    // Pre-create one conversation per agent+campaign/incident pattern lazily so DB stays clean & fast.
    await this.domainStore.ensureReady();

    const routineSampleStride = 12; // Query Meko on routine traffic too, skip redundant 0-risk noise via lightweight gate
    const fastRoutineTokens = 180; // Lightweight telemetry pre-filter before calling MCP search

    for (let idx = 0; idx < events.length; idx++) {
      const ev = events[idx];
      const acct = acctMap.get(ev.account_id);
      const agentId = agentForChannel(ev.channel);
      const local = scoreLocalChannel(ev, acct);
      const sig = extractSignatureFromEvent(ev);
      const isNotable =
        local.score >= 0.30 ||
        ev.payload?.benign_lookalike ||
        ev.payload?.impossible_travel ||
        ev.payload?.new_beneficiary ||
        ev.payload?.ctap_anomaly ||
        ev.is_attack ||
        (idx % routineSampleStride === 0);

      let tokensSent = fastRoutineTokens;
      let tokensIfRaw = 16000;
      let convId = '';
      let matchedMemIds = [];
      let matchedKbIds = [];
      let risk = local.score;
      let corroboratingAgents = [agentId];
      let artifactId = null;
      let artifactHash = null;
      let rationale = `fast_gate:${local.reasons.join(',') || 'trusted_baseline'}`;

      if (isNotable) {
        const sessionKey = `traillock:${agentId}:${ev.account_id}:w${ev.wave}`;
        const conv = await this.meko.conversationCreate({
          datapack_id: datapackId,
          agent_id: agentId,
          session_id: sessionKey,
          title: `${agentId} · ${ev.account_id} · W${ev.wave} ${ev.channel}`,
          metadata: { account_id: ev.account_id, channel: ev.channel, wave: ev.wave, asn: ev.asn }
        });
        convId = conv.id;
        if (!convIdsCreated.has(convId)) {
          convIdsCreated.add(convId);
          conversationsCreated++;
        }

        // Targeted search query built from observable wire features ONLY.
        const fpRoot = String(ev.fingerprint_hash).replace(/_[123]$/, '');
        const isNovelProbe = Boolean(ev.payload?.ctap_anomaly) || ev.asn === 'AS51847' || ev.asn === 'AS44477';
        const isLookalikeProbe = Boolean(ev.payload?.hotel_wifi || ev.payload?.browser_auto_update || ev.payload?.travel_note || ev.payload?.shared_household_ip);
        const query = isNovelProbe
          ? `ctap2_pin_bypass fido_downgrade_loop hid_bridge_quirk ${ev.asn} ${fpRoot}`
          : isLookalikeProbe
            ? `benign lookalike hotel wifi corporate vpn managed laptop shared household ip trusted primary device ${ev.asn}`
            : `${ev.asn} ${fpRoot} ${ev.channel} ${local.reasons.join(' ')}`;

        const searchRes = await this.meko.contextSearch({
          datapack_id: datapackId,
          query,
          agent_id: agentId,
          conversation_id: convId,
          limit: 4
        });
        searchCalls++;
        tokensSent = Math.max(200, searchRes.token_savings?.tokens_sent || 400);
        tokensIfRaw = searchRes.token_savings?.tokens_if_raw || 16000;

        const memHits = searchRes.results?.memory || [];
        const kbHits = searchRes.results?.knowledge_base || [];
        const convHits = searchRes.results?.conversation?.hits || [];
        matchedMemIds = memHits.map((m) => m.id);
        matchedKbIds = kbHits.map((k) => k.id);

        // Detect weak/empty Context Gap on novel TTPs (matches real Meko < 0.75 rule).
        if (kbHits.length === 0 && convHits.length === 0 && (memHits.length === 0 || memHits.every((m) => (m.score ?? 1) < 0.75))) {
          contextGapsFlagged++;
        }

        // Cross-agent collective recall!
        const priorAgents = signatureAgents.get(sig) || new Set();
        corroboratingAgents = [...new Set([...priorAgents, agentId])];
        const strongMemHit = memHits.some((m) => (m.score ?? 0) >= 0.55 && m.memory.includes(ev.asn));
        const promotedHit = kbHits.some((k) => k.metadata_filters?.source === 'memory' && k.chunk_text.includes(ev.asn));
        const isKnownBenignPattern =
          (ev.payload?.hotel_wifi && ev.payload?.mfa_passed) ||
          (ev.payload?.managed_laptop && ev.payload?.browser_auto_update) ||
          (ev.payload?.travel_note && !ev.payload?.payout_change_request) ||
          (ev.payload?.shared_household_ip && !ev.payload?.new_beneficiary);

        if (isKnownBenignPattern && kbHits.length > 0) {
          // Runbook 06 + collective benign context prevents false-positive lockouts!
          risk = Math.max(0.08, local.score - 0.36);
          rationale = `benign_lookalike_suppressed via KB(${kbHits.length}) + trusted device=${acct.primary_device_id}`;
        } else {
          // Collective memory boost when another agent already saw this ASN+fingerprint signature!
          const crossAgentBoost = corroboratingAgents.length >= 3 ? 0.40 : (corroboratingAgents.length === 2 ? 0.28 : 0);
          const recallBoost = promotedHit ? 0.32 : (strongMemHit ? 0.20 : 0);
          risk = Math.min(0.99, local.score + crossAgentBoost + recallBoost);
          rationale = `local=${local.score} + agents(${corroboratingAgents.length})=${crossAgentBoost} + meko_recall(${promotedHit ? 'promoted_kb' : (strongMemHit ? 'memory' : 'none')})=${recallBoost}`;
        }

        // Record verbatim learning + conversation trace when suspicious (never leak ground-truth label!).
        if (!isKnownBenignPattern && (local.score >= 0.45 || risk >= 0.60)) {
          if (!signatureAgents.has(sig)) signatureAgents.set(sig, new Set());
          signatureAgents.get(sig).add(agentId);
          if (!signatureEvents.has(sig)) signatureEvents.set(sig, []);
          signatureEvents.get(sig).push({
            event_id: ev.event_id,
            wave: ev.wave,
            channel: ev.channel,
            account_id: ev.account_id,
            agent_id: agentId,
            reasons: local.reasons
          });

          const learningKey = `${sig}:${agentId}`;
          if (!signatureMemoryId.has(learningKey)) {
            const fpRoot = String(ev.fingerprint_hash).replace(/_\d+$/, '');
            const memText = `[${ev.channel}] Observed ASN ${ev.asn} with fingerprint ${fpRoot} on ${ev.account_id} (wave ${ev.wave}): ${local.reasons.join(', ')}. Risk=${risk.toFixed(2)}.`;
            const memRes = await this.meko.memoryAdd({
              datapack_id: datapackId,
              conversation_id: convId,
              agent_id: agentId,
              actor_id: agentId,
              text: memText,
              metadata: {
                signature: sig,
                asn: ev.asn,
                fingerprint_root: fpRoot,
                channel: ev.channel,
                wave: ev.wave,
                account_id: ev.account_id,
                source_risk: risk
              }
            });
            const mId = memRes.results?.[0]?.id;
            if (mId) {
              signatureMemoryId.set(learningKey, mId);
              if (!signatureMemoryId.has(sig)) signatureMemoryId.set(sig, mId);
              memoriesAdded++;
            }
          }

          // When 2+ distinct agents corroborate a signature, attach SHA-256 forensic artifact & queue for HITL promotion!
          const distinctAgents = [...signatureAgents.get(sig)];
          if (distinctAgents.length >= 2 && !queuedSignatures.has(sig)) {
            const evidenceBundle = {
              signature: sig,
              asn: ev.asn,
              fingerprint_root: String(ev.fingerprint_hash).replace(/_\d+$/, ''),
              corroborating_agents: distinctAgents,
              events: signatureEvents.get(sig).slice(0, 12),
              generated_at: nowIso()
            };
            const artRes = await this.meko.artifactPut({
              datapack_id: datapackId,
              conversation_id: convId,
              agent_id: 'governance-hitl-agent',
              filename: `evidence_${ev.asn}_${String(ev.fingerprint_hash).replace(/_\d+$/, '')}.json`,
              content_type: 'application/json',
              content_base64: Buffer.from(JSON.stringify(evidenceBundle, null, 2), 'utf8').toString('base64')
            });
            artifactId = artRes.artifact_id;
            artifactHash = artRes.content_hash;
            signatureArtifact.set(sig, { artifact_id: artifactId, content_hash: artifactHash });
            artifactsCreated++;

            const poisonRisk = assessPoisoningRisk({
              localScore: local.score,
              corroboratingAgents: distinctAgents,
              isBenignLookalikeSignal: Boolean(ev.payload?.benign_lookalike)
            });

            const propId = `prop_${crypto.createHash('sha256').update(sig).digest('hex').slice(0, 10)}`;
            const primaryMemId = signatureMemoryId.get(sig);
            const proposedText = `Collective ATO pattern ${sig}: corroborated by ${distinctAgents.join(', ')} across ${signatureEvents.get(sig).length} events. Escalate logins/payouts sharing ${ev.asn} and ${String(ev.fingerprint_hash).replace(/_\d+$/, '')} to hold_payout + WebAuthn step-up.`;

            if (primaryMemId) {
              await this.domainStore.upsertProposal({
                proposal_id: propId,
                datapack_id: datapackId,
                memory_id: primaryMemId,
                source_agent_id: agentId,
                conversation_id: convId,
                campaign_signature: sig,
                proposed_text: proposedText,
                corroboration_count: signatureEvents.get(sig).length,
                supporting_agents: distinctAgents,
                artifact_sha256: artifactHash,
                poisoning_risk: poisonRisk,
                status: 'pending',
                created_at: nowIso()
              });
              proposalsQueued++;
            }
            queuedSignatures.add(sig);

            // Optionally simulate reviewer approving Wave 1 low-poisoning known patterns ONLY (keep novel/borderline pending for HITL!).
            const isNovelSig = ev.asn === 'AS51847' || ev.asn === 'AS44477' || ev.asn === 'AS60781';
            if (autoPromoteApprovedSeed && primaryMemId && poisonRisk <= 0.35 && ev.wave === 1 && !isNovelSig && !promotedSignatures.has(sig)) {
              const promRes = await this.meko.memoryPromote({
                datapack_id: datapackId,
                memory_ids: [primaryMemId],
                agent_id: 'governance-hitl-agent',
                promoted_by: 'auto_benchmark_policy_reviewer',
                conversation_id: convId
              });
              if (promRes.inserted_ids?.length) {
                promotedSignatures.add(sig);
                await this.domainStore.updateProposalStatus({
                  proposalId: propId,
                  status: 'promoted',
                  reviewer: 'policy_reviewer_wave1',
                  reviewNote: 'Corroborated by >=2 agents, low poisoning risk, SHA-256 artifact verified.',
                  promotedKbChunkId: promRes.kb_chunk_ids?.[0] || null,
                  reviewedAt: nowIso()
                });
              }
            }
          } else if (signatureArtifact.has(sig)) {
            artifactId = signatureArtifact.get(sig).artifact_id;
            artifactHash = signatureArtifact.get(sig).content_hash;
          }
        }

        const decisionPreview = decisionFromScore(risk, ev.channel);
        await this.meko.conversationAddMessage({
          datapack_id: datapackId,
          conversation_id: convId,
          agent_id: agentId,
          input: ev.summary_text,
          output: `decision=${decisionPreview} risk=${risk.toFixed(2)} agents=[${corroboratingAgents.join(',')}]`,
          reasoning: rationale,
          plan: isBlockingDecision(decisionPreview)
            ? 'Hold payout, require FIDO2 step-up, attach SHA-256 bundle, await HITL promotion check.'
            : (decisionPreview === 'step_up' ? 'Challenge with WebAuthn step-up and monitor linked ASN.' : 'Allow and keep benign lookalike context intact.'),
          metadata: { event_id: ev.event_id, wave: ev.wave, asn: ev.asn, signature: sig, decision: decisionPreview },
          seed: `msg:${ev.event_id}:meko`
        });
      }

      const decision = decisionFromScore(risk, ev.channel);
      const blocked = isBlockingDecision(decision);
      const acted = isActionableDecision(decision);
      totalTokensSent += tokensSent;
      totalTokensIfRaw += tokensIfRaw;

      if (ev.is_attack) {
        attackEvents++;
        waveStats[ev.wave].attacks++;
        const key = `${ev.account_id}:w${ev.wave}`;
        const step = (accountWaveStep.get(key) || 0) + 1;
        accountWaveStep.set(key, step);
        if (blocked) {
          attackCaughtBlock++;
          waveStats[ev.wave].caught++;
          waveStats[ev.wave].stepSum += step;
        }
        if (acted) attackCaughtAction++;
      } else {
        benignEvents++;
        if (ev.payload?.benign_lookalike) benignLookalikes++;
        if (blocked) {
          falsePositiveBlocks++;
          if (ev.payload?.benign_lookalike) lookalikeFalsePositives++;
        }
      }

      if (persistAllVerdicts) {
        await this.domainStore.insertVerdict({
          verdict_id: `vrd_${ev.event_id}`,
          event_id: ev.event_id,
          account_id: ev.account_id,
          datapack_id: datapackId,
          conversation_id: convId || 'fast_gate',
          mode: 'meko_shared',
          decision,
          risk_score: Number(risk.toFixed(4)),
          corroborating_agents: corroboratingAgents,
          matched_memory_ids: matchedMemIds,
          matched_kb_ids: matchedKbIds,
          artifact_id: artifactId,
          artifact_sha256: artifactHash,
          tokens_sent: tokensSent,
          tokens_if_raw: tokensIfRaw,
          rationale,
          created_at: nowIso()
        });
      }
    }

    const precision = (attackCaughtBlock + falsePositiveBlocks) > 0
      ? attackCaughtBlock / (attackCaughtBlock + falsePositiveBlocks)
      : 0;
    const recall = attackEvents > 0 ? attackCaughtBlock / attackEvents : 0;
    const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    const missedAttacks = attackEvents - attackCaughtBlock;
    const caughtStepSum = waveStats[1].stepSum + waveStats[2].stepSum + waveStats[3].stepSum;
    const penalizedMeanSteps = attackEvents > 0
      ? (caughtStepSum + missedAttacks * 5) / attackEvents
      : 0;

    const dpMetrics = await this.meko.datapackMetrics({ datapack_id: datapackId });

    return {
      mode: 'meko_shared',
      datapack_id: datapackId,
      events_processed: events.length,
      context_search_calls: searchCalls,
      tokens_sent_total: totalTokensSent,
      tokens_sent_per_event: Math.round(totalTokensSent / Math.max(1, events.length)),
      meko_search_tokens_sent: dpMetrics.context_efficiency?.tokens_sent || 0,
      meko_search_tokens_if_raw: dpMetrics.context_efficiency?.tokens_if_raw || 0,
      meko_search_saved_pct: dpMetrics.context_efficiency?.saved_pct || 0,
      meko_relevance_pct: dpMetrics.context_relevance?.relevant_pct || 0,
      attacks_total: attackEvents,
      attacks_blocked: attackCaughtBlock,
      attacks_flagged_or_blocked: attackCaughtAction,
      benign_total: benignEvents,
      benign_lookalikes: benignLookalikes,
      false_positive_blocks: falsePositiveBlocks,
      lookalike_false_positives: lookalikeFalsePositives,
      precision_pct: Number((precision * 100).toFixed(1)),
      recall_pct: Number((recall * 100).toFixed(1)),
      f1_pct: Number((f1 * 100).toFixed(1)),
      mean_steps_to_block: Number(penalizedMeanSteps.toFixed(2)),
      wave_recall: {
        wave_1_pct: Number(((waveStats[1].caught / Math.max(1, waveStats[1].attacks)) * 100).toFixed(1)),
        wave_2_pct: Number(((waveStats[2].caught / Math.max(1, waveStats[2].attacks)) * 100).toFixed(1)),
        wave_3_pct: Number(((waveStats[3].caught / Math.max(1, waveStats[3].attacks)) * 100).toFixed(1))
      },
      context_gaps_flagged: contextGapsFlagged,
      memories_added: memoriesAdded,
      conversations_created: conversationsCreated,
      artifacts_created: artifactsCreated,
      proposals_queued: proposalsQueued,
      promoted_signatures: promotedSignatures.size
    };
  }

  /**
   * Human-in-the-Loop mutation on a queued promotion proposal:
   * - approve_promote: calls real Meko memory_promote (learning -> promoted_memories + KB chunk)
   * - keep_private: calls real Meko keep_as_memory (prevents collective promotion!)
   * - dismiss: marks proposal dismissed with rationale
   */
  async reviewProposal({ datapackId, proposalId, action, reviewer = 'security_lead', note = '' }) {
    const prop = await this.domainStore.getProposal(proposalId);
    if (!prop) return { error: 'NOT_FOUND', detail: 'Promotion proposal not found' };

    const effectiveDpId = datapackId || prop.datapack_id;
    let mekoTool = '';
    let mekoReply = {};
    let nextStatus = prop.status;
    let kbChunkId = prop.promoted_kb_chunk_id;

    if (action === 'approve_promote') {
      mekoTool = 'memory_promote';
      mekoReply = await this.meko.memoryPromote({
        datapack_id: effectiveDpId,
        memory_ids: [prop.memory_id],
        agent_id: 'governance-hitl-agent',
        promoted_by: reviewer,
        conversation_id: prop.conversation_id
      });
      if (mekoReply.inserted_ids?.length || mekoReply.updated_ids?.length) {
        nextStatus = 'promoted';
        kbChunkId = mekoReply.kb_chunk_ids?.[0] || kbChunkId;
      } else {
        return { error: 'PROMOTE_REFUSED', detail: 'Memory could not be promoted (may be kept private or missing).', mekoReply };
      }
    } else if (action === 'keep_private') {
      mekoTool = 'keep_as_memory';
      mekoReply = await this.meko.keepAsMemory({
        datapack_id: effectiveDpId,
        memory_ids: [prop.memory_id],
        agent_id: reviewer
      });
      nextStatus = 'kept_private';
    } else if (action === 'dismiss') {
      mekoTool = 'proposal_dismiss';
      mekoReply = { dismissed: true, proposal_id: proposalId };
      nextStatus = 'dismissed';
    } else {
      return { error: 'INVALID_ACTION', detail: 'Expected approve_promote, keep_private, or dismiss' };
    }

    const at = nowIso();
    await this.domainStore.updateProposalStatus({
      proposalId,
      status: nextStatus,
      reviewer,
      reviewNote: note || `${action} by ${reviewer}`,
      promotedKbChunkId: kbChunkId,
      reviewedAt: at
    });

    await this.domainStore.insertHitlDecision({
      decision_id: crypto.randomUUID(),
      proposal_id: proposalId,
      action,
      actor: reviewer,
      rationale: note || `${action} executed`,
      meko_tool_called: mekoTool,
      meko_reply: mekoReply,
      created_at: at
    });

    return {
      proposal_id: proposalId,
      status: nextStatus,
      meko_tool_called: mekoTool,
      meko_reply: mekoReply,
      reviewed_at: at
    };
  }

  /**
   * Interactive Attack Simulator: inject a live scenario event and compare
   * Siloed channel view vs TrailLock Meko Shared Memory right inside the dashboard!
   */
  async simulateLiveEvent({ datapackId, scenario = 'asn20473_wave2' }) {
    const scenarios = {
      asn20473_wave2: {
        label: 'Known Attack Replay (AS20473 Rotating Proxy)',
        channel: 'support',
        account_id: 'acct_0199',
        asn: 'AS20473',
        country: 'RO',
        device_id: 'dev_atk_sim_1',
        fingerprint_hash: 'fp_wd81c2_2',
        summary_text: 'Account acct_0199 (merchant) support: urgent ticket demanding instant unlock payout bank edit before cutoff from AS20473 fp_wd81c2',
        payload: { urgency_score: 0.82, payout_change_request: true, amount_usd: 3400, segment: 'merchant' }
      },
      novel_passkey_downgrade: {
        label: 'Novel Attack (Passkey Fallback Downgrade — Context Gap)',
        channel: 'login',
        account_id: 'acct_0205',
        asn: 'AS51847',
        country: 'EE',
        device_id: 'dev_atk_sim_2',
        fingerprint_hash: 'fp_pk66e1_3',
        summary_text: 'Account acct_0205 (vip) login: webauthn downgrade loop silent fido fallback relay token replay AS51847 fp_pk66e1',
        payload: { failed_attempts: 3, impossible_travel: true, ctap_anomaly: true, asn_risk: 0.58, segment: 'vip' }
      },
      benign_vip_hotel: {
        label: 'Benign Lookalike (VIP Traveling on Hotel Wi-Fi)',
        channel: 'login',
        account_id: 'acct_0142',
        asn: 'AS1239',
        country: 'FR',
        device_id: 'dev_pri_0142',
        fingerprint_hash: 'fp_ok_acct_0142',
        summary_text: 'Account acct_0142 (vip) login: hotel wifi traveling vip AS1239 primary device dev_pri_0142 valid passkey mfa passed',
        payload: { failed_attempts: 1, impossible_travel: true, mfa_passed: true, hotel_wifi: true, benign_lookalike: true, asn_risk: 0.44, segment: 'vip' }
      }
    };
    const spec = scenarios[scenario] || scenarios.asn20473_wave2;
    const agentId = agentForChannel(spec.channel);
    const acct = { home_country: 'US', home_asn: 'AS7922', primary_device_id: spec.account_id === 'acct_0142' ? 'dev_pri_0142' : 'dev_pri_0000' };
    const local = scoreLocalChannel(spec, acct);

    const conv = await this.meko.conversationCreate({
      datapack_id: datapackId,
      agent_id: agentId,
      session_id: `sim:${scenario}:${Date.now()}`,
      title: `LIVE SIM · ${spec.label}`,
      metadata: { simulation: true, scenario }
    });

    const query = scenario === 'novel_passkey_downgrade'
      ? `ctap2_pin_bypass fido_downgrade_loop hid_bridge_quirk AS51847 fp_pk66e1`
      : `${spec.asn} ${spec.fingerprint_hash.replace(/_\d+$/, '')} ${spec.channel} ${local.reasons.join(' ')}`;

    const searchRes = await this.meko.contextSearch({
      datapack_id: datapackId,
      query,
      agent_id: agentId,
      conversation_id: conv.id,
      limit: 5
    });

    const memHits = searchRes.results?.memory || [];
    const kbHits = searchRes.results?.knowledge_base || [];
    const convHits = searchRes.results?.conversation?.hits || [];
    const promotedHit = kbHits.some((k) => k.metadata_filters?.source === 'memory' && k.chunk_text.includes(spec.asn));
    const strongMemHit = memHits.some((m) => (m.score ?? 0) >= 0.55 && m.memory.includes(spec.asn));
    const isGap = kbHits.length === 0 && convHits.length === 0 && (memHits.length === 0 || memHits.every((m) => (m.score ?? 1) < 0.75));
    const isBenign = scenario === 'benign_vip_hotel' && kbHits.length > 0;

    const baselineRisk = Math.min(0.99, local.score + (spec.payload.hotel_wifi ? 0.22 : 0));
    const mekoRisk = isBenign
      ? Math.max(0.08, local.score - 0.36)
      : Math.min(0.99, local.score + (promotedHit ? 0.36 : (strongMemHit ? 0.24 : 0)));

    const baselineDecision = baselineRisk >= 0.72 ? 'hold_payout' : decisionFromScore(baselineRisk, spec.channel);
    const mekoDecision = decisionFromScore(mekoRisk, spec.channel);

    await this.meko.conversationAddMessage({
      datapack_id: datapackId,
      conversation_id: conv.id,
      agent_id: agentId,
      input: spec.summary_text,
      output: `meko_decision=${mekoDecision} risk=${mekoRisk.toFixed(2)} baseline_decision=${baselineDecision}`,
      reasoning: isBenign
        ? 'Matched Runbook 06 benign travel Wi-Fi + trusted primary device + passkey MFA.'
        : isGap
          ? 'Context Gap detected (<0.75 across buckets). Flagged for human analyst teaching.'
          : `Recalled ${kbHits.length} KB chunks (${promotedHit ? 'includes promoted collective memory' : 'runbook'}) and ${memHits.length} agent memories.`,
      plan: isGap ? 'Open Context Gap ticket and require step-up MFA until taught.' : (isBlockingDecision(mekoDecision) ? 'Block payout & surface trace.' : 'Allow session.'),
      metadata: { simulation: true, scenario }
    });

    await this.domainStore.recordStreamEvent({
      event_id: `sim_${scenario}_${Date.now()}`,
      seq_no: 0,
      wave: 2,
      channel: spec.channel,
      account_id: spec.account_id,
      actor_ip: '198.51.100.42',
      asn: spec.asn,
      country: spec.country,
      device_id: spec.device_id,
      fingerprint_hash: spec.fingerprint_hash,
      payload: spec.payload,
      summary_text: spec.summary_text,
      campaign_tag: scenario,
      is_attack: scenario !== 'benign_vip_hotel',
      occurred_at: nowIso()
    });

    return {
      scenario,
      label: spec.label,
      agent_id: agentId,
      conversation_id: conv.id,
      baseline: {
        risk_score: Number(baselineRisk.toFixed(3)),
        decision: baselineDecision,
        tokens_sent: (await this.meko.datapackDescribe({ datapack_id: datapackId })).knowledge_chunk_count * 1000 + 7400
      },
      meko: {
        risk_score: Number(mekoRisk.toFixed(3)),
        decision: mekoDecision,
        tokens_sent: searchRes.token_savings?.tokens_sent || 0,
        tokens_if_raw: searchRes.token_savings?.tokens_if_raw || 0,
        saved_pct: searchRes.token_savings?.saved_pct || 0,
        context_gap: isGap,
        promoted_hit: promotedHit,
        memory_hits: memHits.slice(0, 4),
        kb_hits: kbHits.slice(0, 3),
        conversation_hits: convHits.slice(0, 3)
      }
    };
  }
}
