import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { APP_ROOT } from './config.mjs';

function nowIso() {
  return new Date().toISOString();
}

function safeParseJson(val, fallback) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(String(val));
  } catch {
    return fallback;
  }
}

function normalizeProposalRow(row) {
  if (!row) return null;
  const agents = Array.isArray(row.supporting_agents)
    ? row.supporting_agents
    : safeParseJson(row.supporting_agents_json, []);
  return {
    proposal_id: row.proposal_id,
    datapack_id: row.datapack_id ?? row.meko_datapack_id ?? '',
    memory_id: row.memory_id ?? row.meko_memory_id ?? '',
    source_agent_id: row.source_agent_id,
    conversation_id: row.conversation_id,
    campaign_signature: row.campaign_signature,
    proposed_text: row.proposed_text,
    corroboration_count: Number(row.corroboration_count ?? 0),
    supporting_agents: agents,
    supporting_agents_json: JSON.stringify(agents),
    artifact_sha256: row.artifact_sha256 ?? null,
    poisoning_risk: Number(row.poisoning_risk ?? 0),
    status: row.status,
    reviewer: row.reviewer ?? null,
    review_note: row.review_note ?? null,
    promoted_kb_chunk_id: row.promoted_kb_chunk_id ?? null,
    created_at: row.created_at,
    reviewed_at: row.reviewed_at ?? null
  };
}

function normalizeHitlRow(row) {
  if (!row) return null;
  const reply = safeParseJson(row.meko_reply_json, {});
  return {
    decision_id: row.decision_id,
    proposal_id: row.proposal_id ?? null,
    question_key: row.question_key ?? null,
    action: row.action,
    actor: row.actor,
    rationale: row.rationale,
    meko_tool_called: row.meko_tool_called,
    meko_reply: reply,
    meko_reply_json: typeof row.meko_reply_json === 'string' ? row.meko_reply_json : JSON.stringify(reply),
    created_at: row.created_at
  };
}

/**
 * Decoupled TrailLock domain relational store managing:
 * - fraud_accounts, fraud_events, stream_events
 * - fraud_verdicts, promotion_proposals, hitl_decisions
 *
 * Works identically in BOTH MEKO_MODE=local and MEKO_MODE=cloud:
 * (a) When DATABASE_URL / YUGABYTE_DATABASE_URL is set, uses optional PostgreSQL / YugabyteDB via dynamic import('pg')
 *     and applies app/sql/yugabyte_schema.sql.
 * (b) Otherwise uses an always-available zero-dependency node:sqlite domain DB (TRAILLOCK_DOMAIN_DB),
 *     co-locating with Meko's local SQLite handle when running local mode without a separate TRAILLOCK_DOMAIN_DB override.
 */
export class TrailLockDomainStore {
  constructor({ config, existingSqliteDb = null } = {}) {
    this.config = config || {};
    this.databaseUrl = this.config.databaseUrl || this.config.yugabyteDatabaseUrl || '';
    this.domainDbPath = this.config.domainDbPath || path.join(APP_ROOT, 'data', 'traillock_domain.db');
    this.existingSqliteDb = existingSqliteDb;
    this.backend = this.databaseUrl ? 'postgres' : 'sqlite';
    this.sqlite = null;
    this.ownsSqlite = false;
    this.pgPool = null;
    this.readyPromise = null;
  }

  async ensureReady() {
    if (!this.readyPromise) {
      this.readyPromise = this._init().catch((err) => {
        this.readyPromise = null;
        throw err;
      });
    }
    return this.readyPromise;
  }

  async _init() {
    if (this.backend === 'postgres') {
      let pgMod;
      try {
        pgMod = await import('pg');
      } catch (err) {
        throw new Error(
          `DATABASE_URL is configured for PostgreSQL/YugabyteDB domain storage, but the optional "pg" package is not installed. ` +
          `Install it with "npm install pg" inside app/ (or unset DATABASE_URL to use the built-in node:sqlite domain store at TRAILLOCK_DOMAIN_DB). ` +
          `Original error: ${err.message}`
        );
      }
      const Pool = pgMod.Pool || pgMod.default?.Pool;
      if (!Pool) {
        throw new Error('Loaded "pg" module does not export Pool.');
      }
      this.pgPool = new Pool({ connectionString: this.databaseUrl });
      const schemaPath = path.join(APP_ROOT, 'sql', 'yugabyte_schema.sql');
      if (fs.existsSync(schemaPath)) {
        const ddl = fs.readFileSync(schemaPath, 'utf8');
        await this.pgPool.query(ddl);
      }
      await this.pgPool.query(`
        CREATE TABLE IF NOT EXISTS stream_events (
          event_id TEXT PRIMARY KEY,
          seq_no BIGINT NOT NULL,
          wave INTEGER NOT NULL,
          channel TEXT NOT NULL,
          account_id TEXT NOT NULL,
          actor_ip TEXT NOT NULL,
          asn TEXT NOT NULL,
          country TEXT NOT NULL,
          device_id TEXT NOT NULL,
          fingerprint_hash TEXT NOT NULL,
          payload_json JSONB NOT NULL,
          summary_text TEXT NOT NULL,
          campaign_tag TEXT,
          is_attack BOOLEAN NOT NULL DEFAULT FALSE,
          occurred_at TIMESTAMPTZ NOT NULL
        );
      `);
      return;
    }

    // Always-available node:sqlite domain DB (local OR cloud mode!)
    const useSharedHandle = Boolean(this.existingSqliteDb) && !this.config.explicitDomainDb;
    if (useSharedHandle) {
      this.sqlite = this.existingSqliteDb;
      this.ownsSqlite = false;
    } else {
      if (this.domainDbPath !== ':memory:') {
        fs.mkdirSync(path.dirname(this.domainDbPath), { recursive: true });
      }
      this.sqlite = new DatabaseSync(this.domainDbPath);
      this.sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      this.ownsSqlite = true;
    }

    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS fraud_accounts (
        account_id TEXT PRIMARY KEY,
        segment TEXT NOT NULL,
        home_country TEXT NOT NULL,
        home_asn TEXT NOT NULL,
        primary_device_id TEXT NOT NULL,
        mfa_method TEXT NOT NULL,
        payout_cooldown_hrs INTEGER NOT NULL DEFAULT 24,
        risk_tier TEXT NOT NULL DEFAULT 'normal',
        open_incident_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fraud_events (
        event_id TEXT PRIMARY KEY,
        seq_no INTEGER NOT NULL,
        wave INTEGER NOT NULL,
        channel TEXT NOT NULL,
        account_id TEXT NOT NULL,
        actor_ip TEXT NOT NULL,
        asn TEXT NOT NULL,
        country TEXT NOT NULL,
        device_id TEXT NOT NULL,
        fingerprint_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        campaign_tag TEXT,
        is_attack INTEGER NOT NULL DEFAULT 0,
        occurred_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stream_events (
        event_id TEXT PRIMARY KEY,
        seq_no INTEGER NOT NULL,
        wave INTEGER NOT NULL,
        channel TEXT NOT NULL,
        account_id TEXT NOT NULL,
        actor_ip TEXT NOT NULL,
        asn TEXT NOT NULL,
        country TEXT NOT NULL,
        device_id TEXT NOT NULL,
        fingerprint_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        campaign_tag TEXT,
        is_attack INTEGER NOT NULL DEFAULT 0,
        occurred_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fraud_verdicts (
        verdict_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        datapack_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        decision TEXT NOT NULL,
        risk_score REAL NOT NULL,
        corroborating_agents_json TEXT NOT NULL DEFAULT '[]',
        matched_memory_ids_json TEXT NOT NULL DEFAULT '[]',
        matched_kb_ids_json TEXT NOT NULL DEFAULT '[]',
        artifact_id TEXT,
        artifact_sha256 TEXT,
        tokens_sent INTEGER NOT NULL,
        tokens_if_raw INTEGER NOT NULL,
        rationale TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS promotion_proposals (
        proposal_id TEXT PRIMARY KEY,
        datapack_id TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        source_agent_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        campaign_signature TEXT NOT NULL,
        proposed_text TEXT NOT NULL,
        corroboration_count INTEGER NOT NULL,
        supporting_agents_json TEXT NOT NULL DEFAULT '[]',
        artifact_sha256 TEXT,
        poisoning_risk REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        reviewer TEXT,
        review_note TEXT,
        promoted_kb_chunk_id TEXT,
        created_at TEXT NOT NULL,
        reviewed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS hitl_decisions (
        decision_id TEXT PRIMARY KEY,
        proposal_id TEXT,
        question_key TEXT,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        rationale TEXT NOT NULL,
        meko_tool_called TEXT NOT NULL,
        meko_reply_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  async close() {
    if (this.pgPool) {
      await this.pgPool.end();
      this.pgPool = null;
    }
    if (this.sqlite && this.ownsSqlite) {
      this.sqlite.close();
      this.sqlite = null;
    }
  }

  async seedDomainRows(accounts, events) {
    await this.ensureReady();
    const at = nowIso();
    if (this.backend === 'postgres') {
      const client = await this.pgPool.connect();
      try {
        await client.query('BEGIN');
        for (const a of accounts) {
          await client.query(
            `INSERT INTO fraud_accounts (
              account_id, segment, home_country, home_asn, primary_device_id, mfa_method, payout_cooldown_hrs, risk_tier, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            ON CONFLICT (account_id) DO UPDATE SET
              segment = EXCLUDED.segment,
              home_country = EXCLUDED.home_country,
              home_asn = EXCLUDED.home_asn,
              primary_device_id = EXCLUDED.primary_device_id,
              mfa_method = EXCLUDED.mfa_method,
              payout_cooldown_hrs = EXCLUDED.payout_cooldown_hrs,
              risk_tier = EXCLUDED.risk_tier,
              updated_at = EXCLUDED.updated_at`,
            [a.account_id, a.segment, a.home_country, a.home_asn, a.primary_device_id, a.mfa_method, a.payout_cooldown_hrs, a.risk_tier, at]
          );
        }
        for (const e of events) {
          const vals = [
            e.event_id, e.seq_no, e.wave, e.channel, e.account_id, e.actor_ip, e.asn, e.country,
            e.device_id, e.fingerprint_hash, JSON.stringify(e.payload || {}), e.summary_text, e.campaign_tag ?? null,
            Boolean(e.is_attack), e.occurred_at
          ];
          await client.query(
            `INSERT INTO fraud_events (
              event_id, seq_no, wave, channel, account_id, actor_ip, asn, country, device_id,
              fingerprint_hash, payload_json, summary_text, campaign_tag, is_attack, occurred_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15)
            ON CONFLICT (event_id) DO NOTHING`,
            vals
          );
          await client.query(
            `INSERT INTO stream_events (
              event_id, seq_no, wave, channel, account_id, actor_ip, asn, country, device_id,
              fingerprint_hash, payload_json, summary_text, campaign_tag, is_attack, occurred_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15)
            ON CONFLICT (event_id) DO NOTHING`,
            vals
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      return;
    }

    const db = this.sqlite;
    db.exec('BEGIN');
    try {
      const insAcct = db.prepare(`
        INSERT OR REPLACE INTO fraud_accounts (
          account_id, segment, home_country, home_asn, primary_device_id, mfa_method, payout_cooldown_hrs, risk_tier, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const a of accounts) {
        insAcct.run(a.account_id, a.segment, a.home_country, a.home_asn, a.primary_device_id, a.mfa_method, a.payout_cooldown_hrs, a.risk_tier, at);
      }
      const insEv = db.prepare(`
        INSERT OR REPLACE INTO fraud_events (
          event_id, seq_no, wave, channel, account_id, actor_ip, asn, country, device_id,
          fingerprint_hash, payload_json, summary_text, campaign_tag, is_attack, occurred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insStream = db.prepare(`
        INSERT OR REPLACE INTO stream_events (
          event_id, seq_no, wave, channel, account_id, actor_ip, asn, country, device_id,
          fingerprint_hash, payload_json, summary_text, campaign_tag, is_attack, occurred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const e of events) {
        const pJson = JSON.stringify(e.payload || {});
        const isAtk = e.is_attack ? 1 : 0;
        insEv.run(
          e.event_id, e.seq_no, e.wave, e.channel, e.account_id, e.actor_ip, e.asn, e.country,
          e.device_id, e.fingerprint_hash, pJson, e.summary_text, e.campaign_tag ?? null, isAtk, e.occurred_at
        );
        insStream.run(
          e.event_id, e.seq_no, e.wave, e.channel, e.account_id, e.actor_ip, e.asn, e.country,
          e.device_id, e.fingerprint_hash, pJson, e.summary_text, e.campaign_tag ?? null, isAtk, e.occurred_at
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  async recordStreamEvent(e) {
    await this.ensureReady();
    const occurredAt = e.occurred_at || nowIso();
    const pJson = JSON.stringify(e.payload || {});
    if (this.backend === 'postgres') {
      await this.pgPool.query(
        `INSERT INTO stream_events (
          event_id, seq_no, wave, channel, account_id, actor_ip, asn, country, device_id,
          fingerprint_hash, payload_json, summary_text, campaign_tag, is_attack, occurred_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15)
        ON CONFLICT (event_id) DO UPDATE SET
          summary_text = EXCLUDED.summary_text,
          payload_json = EXCLUDED.payload_json,
          occurred_at = EXCLUDED.occurred_at`,
        [
          e.event_id, e.seq_no ?? 0, e.wave ?? 1, e.channel, e.account_id, e.actor_ip ?? '0.0.0.0',
          e.asn ?? 'AS0', e.country ?? 'US', e.device_id ?? 'dev_unknown', e.fingerprint_hash ?? 'fp_unknown',
          pJson, e.summary_text ?? '', e.campaign_tag ?? null, Boolean(e.is_attack), occurredAt
        ]
      );
      return;
    }
    this.sqlite.prepare(`
      INSERT OR REPLACE INTO stream_events (
        event_id, seq_no, wave, channel, account_id, actor_ip, asn, country, device_id,
        fingerprint_hash, payload_json, summary_text, campaign_tag, is_attack, occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      e.event_id, e.seq_no ?? 0, e.wave ?? 1, e.channel, e.account_id, e.actor_ip ?? '0.0.0.0',
      e.asn ?? 'AS0', e.country ?? 'US', e.device_id ?? 'dev_unknown', e.fingerprint_hash ?? 'fp_unknown',
      pJson, e.summary_text ?? '', e.campaign_tag ?? null, e.is_attack ? 1 : 0, occurredAt
    );
  }

  async listStreamEvents(limit = 50) {
    await this.ensureReady();
    if (this.backend === 'postgres') {
      const { rows } = await this.pgPool.query(
        `SELECT * FROM stream_events ORDER BY occurred_at DESC LIMIT $1`,
        [limit]
      );
      return rows;
    }
    return this.sqlite.prepare(`SELECT * FROM stream_events ORDER BY occurred_at DESC LIMIT ?`).all(limit);
  }

  async insertVerdict(v) {
    await this.ensureReady();
    const at = v.created_at || nowIso();
    if (this.backend === 'postgres') {
      await this.pgPool.query(
        `INSERT INTO fraud_verdicts (
          verdict_id, event_id, account_id, meko_datapack_id, meko_conversation_id, mode, decision,
          risk_score, corroborating_agents, matched_memory_ids, matched_kb_ids,
          artifact_id, artifact_sha256, tokens_sent, tokens_if_raw, rationale, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        ON CONFLICT (verdict_id) DO UPDATE SET
          decision = EXCLUDED.decision,
          risk_score = EXCLUDED.risk_score,
          rationale = EXCLUDED.rationale`,
        [
          v.verdict_id, v.event_id, v.account_id, v.datapack_id, v.conversation_id,
          v.mode || 'meko_shared', v.decision, v.risk_score,
          v.corroborating_agents || [], v.matched_memory_ids || [], v.matched_kb_ids || [],
          v.artifact_id ?? null, v.artifact_sha256 ?? null, v.tokens_sent, v.tokens_if_raw, v.rationale, at
        ]
      );
      return;
    }
    this.sqlite.prepare(`
      INSERT OR REPLACE INTO fraud_verdicts (
        verdict_id, event_id, account_id, datapack_id, conversation_id, mode, decision,
        risk_score, corroborating_agents_json, matched_memory_ids_json, matched_kb_ids_json,
        artifact_id, artifact_sha256, tokens_sent, tokens_if_raw, rationale, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      v.verdict_id, v.event_id, v.account_id, v.datapack_id, v.conversation_id,
      v.mode || 'meko_shared', v.decision, v.risk_score,
      JSON.stringify(v.corroborating_agents || []),
      JSON.stringify(v.matched_memory_ids || []),
      JSON.stringify(v.matched_kb_ids || []),
      v.artifact_id ?? null, v.artifact_sha256 ?? null, v.tokens_sent, v.tokens_if_raw, v.rationale, at
    );
  }

  async upsertProposal(p) {
    await this.ensureReady();
    const at = p.created_at || nowIso();
    const agents = Array.isArray(p.supporting_agents) ? p.supporting_agents : [];
    const status = p.status || 'pending';
    if (this.backend === 'postgres') {
      await this.pgPool.query(
        `INSERT INTO promotion_proposals (
          proposal_id, meko_datapack_id, meko_memory_id, source_agent_id, conversation_id,
          campaign_signature, proposed_text, corroboration_count, supporting_agents,
          artifact_sha256, poisoning_risk, status, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (proposal_id) DO UPDATE SET
          proposed_text = EXCLUDED.proposed_text,
          corroboration_count = EXCLUDED.corroboration_count,
          supporting_agents = EXCLUDED.supporting_agents,
          artifact_sha256 = EXCLUDED.artifact_sha256,
          poisoning_risk = EXCLUDED.poisoning_risk`,
        [
          p.proposal_id, p.datapack_id, p.memory_id, p.source_agent_id, p.conversation_id,
          p.campaign_signature, p.proposed_text, p.corroboration_count, agents,
          p.artifact_sha256 ?? null, p.poisoning_risk, status, at
        ]
      );
      return;
    }
    this.sqlite.prepare(`
      INSERT OR REPLACE INTO promotion_proposals (
        proposal_id, datapack_id, memory_id, source_agent_id, conversation_id,
        campaign_signature, proposed_text, corroboration_count, supporting_agents_json,
        artifact_sha256, poisoning_risk, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      p.proposal_id, p.datapack_id, p.memory_id, p.source_agent_id, p.conversation_id,
      p.campaign_signature, p.proposed_text, p.corroboration_count, JSON.stringify(agents),
      p.artifact_sha256 ?? null, p.poisoning_risk, status, at
    );
  }

  async getProposal(proposalId) {
    await this.ensureReady();
    if (this.backend === 'postgres') {
      const { rows } = await this.pgPool.query(
        `SELECT * FROM promotion_proposals WHERE proposal_id = $1`,
        [proposalId]
      );
      return normalizeProposalRow(rows[0] || null);
    }
    const row = this.sqlite.prepare(`SELECT * FROM promotion_proposals WHERE proposal_id = ?`).get(proposalId);
    return normalizeProposalRow(row || null);
  }

  async listProposals() {
    await this.ensureReady();
    const sql = `SELECT * FROM promotion_proposals ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC`;
    if (this.backend === 'postgres') {
      const { rows } = await this.pgPool.query(sql);
      return rows.map(normalizeProposalRow);
    }
    return this.sqlite.prepare(sql).all().map(normalizeProposalRow);
  }

  async updateProposalStatus({ proposalId, status, reviewer, reviewNote, promotedKbChunkId = null, reviewedAt = nowIso() }) {
    await this.ensureReady();
    if (this.backend === 'postgres') {
      await this.pgPool.query(
        `UPDATE promotion_proposals
         SET status = $1, reviewer = $2, review_note = $3, promoted_kb_chunk_id = $4, reviewed_at = $5
         WHERE proposal_id = $6`,
        [status, reviewer, reviewNote, promotedKbChunkId, reviewedAt, proposalId]
      );
      return;
    }
    this.sqlite.prepare(`
      UPDATE promotion_proposals
      SET status = ?, reviewer = ?, review_note = ?, promoted_kb_chunk_id = ?, reviewed_at = ?
      WHERE proposal_id = ?
    `).run(status, reviewer, reviewNote, promotedKbChunkId, reviewedAt, proposalId);
  }

  async insertHitlDecision(d) {
    await this.ensureReady();
    const at = d.created_at || nowIso();
    const replyStr = JSON.stringify(d.meko_reply ?? {});
    if (this.backend === 'postgres') {
      await this.pgPool.query(
        `INSERT INTO hitl_decisions (
          decision_id, proposal_id, question_key, action, actor, rationale, meko_tool_called, meko_reply_json, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
        [d.decision_id, d.proposal_id ?? null, d.question_key ?? null, d.action, d.actor, d.rationale, d.meko_tool_called, replyStr, at]
      );
      return;
    }
    this.sqlite.prepare(`
      INSERT INTO hitl_decisions (
        decision_id, proposal_id, question_key, action, actor, rationale, meko_tool_called, meko_reply_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(d.decision_id, d.proposal_id ?? null, d.question_key ?? null, d.action, d.actor, d.rationale, d.meko_tool_called, replyStr, at);
  }

  async listHitlDecisions(limit = 30) {
    await this.ensureReady();
    if (this.backend === 'postgres') {
      const { rows } = await this.pgPool.query(
        `SELECT * FROM hitl_decisions ORDER BY created_at DESC LIMIT $1`,
        [limit]
      );
      return rows.map(normalizeHitlRow);
    }
    return this.sqlite
      .prepare(`SELECT * FROM hitl_decisions ORDER BY created_at DESC LIMIT ?`)
      .all(limit)
      .map(normalizeHitlRow);
  }
}
