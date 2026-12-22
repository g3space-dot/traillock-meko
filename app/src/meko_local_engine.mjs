import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const EMBED_DIMS = 384;
export const WEAK_MEMORY_SCORE = 0.75;
export const MEMORY_COSINE_FLOOR = 0.2;
export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
export const TOKENS_PER_KB_RESULT = 1000;
export const TOKENS_PER_MEMORY_RESULT = 200;
export const TOKENS_PER_CONV_BUCKET = 1000;
export const EMPTY_KB_BASELINE_TOKENS = 10000;

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'as', 'into',
  'and', 'or', 'but', 'not', 'if', 'then', 'than', 'that', 'this', 'these',
  'those', 'it', 'its', 'we', 'our', 'they', 'their', 'has', 'have', 'had',
  'do', 'does', 'did', 'will', 'would', 'can', 'could', 'should', 'no', 'yes'
]);

function nowIso() {
  return new Date().toISOString();
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function normalizeConversationId(seed) {
  if (!seed) return crypto.randomBytes(16).toString('hex');
  const clean = String(seed).replace(/-/g, '').trim().toLowerCase();
  if (/^[0-9a-f]{32}$/.test(clean)) return clean;
  return sha256Hex(String(seed)).slice(0, 32);
}

export function normalizeMessageId(seed) {
  if (!seed) return crypto.randomBytes(16).toString('hex');
  return sha256Hex(String(seed)).slice(0, 32);
}

function isUuidLike(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(v);
}

function formatUuid(id) {
  const h = String(id).replace(/-/g, '').toLowerCase();
  if (h.length !== 32) return String(id);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function tokenize(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[._-]+|[._-]+$/g, ''))
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function lightStem(tok) {
  if (tok.length <= 4 || /^[0-9_.-]+$/.test(tok)) return tok;
  return tok
    .replace(/(ations|ition|ation|ment|ness|able|ible|ing|ers|ied|ies|ed|es|s)$/i, '')
    || tok;
}

function hashSlot(str, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return { idx: h % EMBED_DIMS, sign: (h & 0x80000000) ? -1 : 1 };
}

/**
 * Deterministic offline 384-dim feature-hashing embedder (zero downloads, zero paid API keys).
 * Real Meko local uses Xenova/all-MiniLM-L6-v2 (384 dims, q8).
 */
export function embedLocal(text) {
  const vec = new Float32Array(EMBED_DIMS);
  const rawTokens = tokenize(text);
  const stemmed = rawTokens.map(lightStem);

  const addFeature = (feat, weight) => {
    const { idx, sign } = hashSlot(feat, 0x811c9dc5);
    vec[idx] += sign * weight;
    const { idx: idx2, sign: sign2 } = hashSlot(feat, 0x9e3779b9);
    vec[idx2] += sign2 * weight * 0.5;
  };

  for (let i = 0; i < stemmed.length; i++) {
    const raw = rawTokens[i];
    const st = stemmed[i];
    const isIdentifier = /\d/.test(raw) || raw.includes('_') || raw.includes('-');
    addFeature(`w:${st}`, isIdentifier ? 2.4 : 1.3);
    if (isIdentifier) addFeature(`id:${raw}`, 2.8);
    if (i + 1 < stemmed.length) {
      addFeature(`b:${st}_${stemmed[i + 1]}`, 1.1);
    }
    if (raw.length >= 4 && !isIdentifier) {
      for (let j = 0; j <= Math.min(raw.length - 4, 8); j++) {
        addFeature(`c:${raw.slice(j, j + 4)}`, 0.25);
      }
    }
  }

  let norm = 0;
  for (let i = 0; i < EMBED_DIMS; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < EMBED_DIMS; i++) vec[i] /= norm;
  }
  return vec;
}

function cosineSim(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return Math.max(0, Math.min(1, dot));
}

function vecToBlob(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function blobToVec(blob) {
  if (!blob) return new Float32Array(EMBED_DIMS);
  const buf = Buffer.from(blob);
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function extractEntities(text) {
  const entities = new Set();
  const s = String(text);
  const patterns = [
    /\bAS\d{3,6}\b/gi,
    /\bfp_[a-z0-9]{4,16}\b/gi,
    /\bdev_[a-z0-9_-]{3,20}\b/gi,
    /\bacct_[a-z0-9_-]{3,20}\b/gi,
    /\bcamp_[a-z0-9_-]{2,24}\b/gi,
    /\b\d{1,3}(?:\.\d{1,3}){2,3}\b/g,
    /\b(?:sim[-_]?swap|webdriver|credential[-_]?stuffing|oauth[-_]?consent|gift[-_]?card|payout[-_]?reset|proxy[-_]?pool|headless[-_]?chrome|email[-_]?change|travel[-_]?vpn)\b/gi
  ];
  for (const re of patterns) {
    const matches = s.match(re) || [];
    for (const m of matches) entities.add(m.toLowerCase());
  }
  return [...entities];
}

function computeBm25Map(queryTerms, docs) {
  const N = Math.max(1, docs.length);
  const df = new Map();
  let totalLen = 0;
  const docTokens = docs.map((d) => {
    const toks = tokenize(d.text).map(lightStem);
    totalLen += toks.length;
    const seen = new Set(toks);
    for (const t of seen) df.set(t, (df.get(t) || 0) + 1);
    return toks;
  });
  const avgdl = Math.max(1, totalLen / N);
  const k1 = 1.2;
  const b = 0.75;
  const uniqueQuery = [...new Set(queryTerms.map(lightStem))];

  const scores = new Map();
  for (let i = 0; i < docs.length; i++) {
    const toks = docTokens[i];
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    let raw = 0;
    for (const qt of uniqueQuery) {
      const f = tf.get(qt) || 0;
      if (f === 0) continue;
      const n = df.get(qt) || 0;
      // Smooth IDF so small corpora still distinguish exact rare tokens.
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      const num = f * (k1 + 1);
      const den = f + k1 * (1 - b + b * (toks.length / avgdl));
      raw += idf * (num / den);
    }
    if (raw > 0) {
      // Sigmoid normalization tuned so strong multi-term/rare hits score 0.65-0.95.
      const norm = 1 / (1 + Math.exp(-(raw - 2.1) * 0.75));
      scores.set(docs[i].id, { raw, norm });
    } else {
      scores.set(docs[i].id, { raw: 0, norm: 0 });
    }
  }
  return scores;
}

/**
 * Exact Meko Context Engine fusion score formula from src/meko/context_engine/src/scoring.ts:
 *   min((semantic + bm25 + boost) / (1 + [bm25 > 0] + 0.5 * [boost > 0]), 1)
 */
export function mekoFuseScore(semantic, bm25Norm, entityBoost) {
  const denom = 1 + (bm25Norm > 0 ? 1 : 0) + (entityBoost > 0 ? 0.5 : 0);
  return Math.min(1, Math.max(0, (semantic + bm25Norm + entityBoost) / denom));
}

function matchesFilterObject(row, filterObj) {
  if (!filterObj || typeof filterObj !== 'object') return true;
  if (Array.isArray(filterObj.AND || filterObj.$and)) {
    return (filterObj.AND || filterObj.$and).every((sub) => matchesFilterObject(row, sub));
  }
  if (Array.isArray(filterObj.OR || filterObj.$or)) {
    return (filterObj.OR || filterObj.$or).some((sub) => matchesFilterObject(row, sub));
  }
  if (filterObj.NOT || filterObj.$not) {
    return !matchesFilterObject(row, filterObj.NOT || filterObj.$not);
  }
  for (const [k, cond] of Object.entries(filterObj)) {
    if (k === 'AND' || k === 'OR' || k === 'NOT' || k === '$and' || k === '$or' || k === '$not') continue;
    const val = Object.prototype.hasOwnProperty.call(row, k) ? row[k] : row.metadata?.[k];
    if (cond === '*') {
      if (val === undefined || val === null || val === '') return false;
      continue;
    }
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      const ops = Object.entries(cond);
      if (ops.length !== 1) return false;
      const [op, target] = ops[0];
      if (op === 'eq' && val !== target) return false;
      if (op === 'ne' && val === target) return false;
      if (op === 'gt' && !(val > target)) return false;
      if (op === 'gte' && !(val >= target)) return false;
      if (op === 'lt' && !(val < target)) return false;
      if (op === 'lte' && !(val <= target)) return false;
      if (op === 'in' && (!Array.isArray(target) || !target.includes(val))) return false;
      if (op === 'nin' && (!Array.isArray(target) || target.includes(val))) return false;
      if (op === 'contains' && !String(val ?? '').includes(String(target))) return false;
      if (op === 'icontains' && !String(val ?? '').toLowerCase().includes(String(target).toLowerCase())) return false;
    } else if (Array.isArray(cond)) {
      if (!cond.includes(val)) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

/**
 * 2D PCA projection via power iteration (mirrors Meko's GET /datapacks/:id/memory-map).
 */
function projectPca2d(vectors) {
  const n = vectors.length;
  if (n === 0) return { coords: [], mean: new Float32Array(EMBED_DIMS), pc1: new Float32Array(EMBED_DIMS), pc2: new Float32Array(EMBED_DIMS) };
  const mean = new Float32Array(EMBED_DIMS);
  for (const v of vectors) {
    for (let i = 0; i < EMBED_DIMS; i++) mean[i] += v[i];
  }
  for (let i = 0; i < EMBED_DIMS; i++) mean[i] /= n;

  const centered = vectors.map((v) => {
    const c = new Float32Array(EMBED_DIMS);
    for (let i = 0; i < EMBED_DIMS; i++) c[i] = v[i] - mean[i];
    return c;
  });

  const powerIter = (deflateVec = null, seedOffset = 1) => {
    let w = new Float32Array(EMBED_DIMS);
    for (let i = 0; i < EMBED_DIMS; i++) w[i] = Math.sin((i + 1) * (1.73 + seedOffset));
    for (let iter = 0; iter < 18; iter++) {
      const next = new Float32Array(EMBED_DIMS);
      for (const c of centered) {
        let dot = 0;
        for (let i = 0; i < EMBED_DIMS; i++) dot += c[i] * w[i];
        for (let i = 0; i < EMBED_DIMS; i++) next[i] += c[i] * dot;
      }
      if (deflateVec) {
        let proj = 0;
        for (let i = 0; i < EMBED_DIMS; i++) proj += next[i] * deflateVec[i];
        for (let i = 0; i < EMBED_DIMS; i++) next[i] -= proj * deflateVec[i];
      }
      let norm = 0;
      for (let i = 0; i < EMBED_DIMS; i++) norm += next[i] * next[i];
      norm = Math.sqrt(norm);
      if (norm < 1e-8) break;
      for (let i = 0; i < EMBED_DIMS; i++) w[i] = next[i] / norm;
    }
    return w;
  };

  const pc1 = powerIter(null, 0);
  const pc2 = powerIter(pc1, 2.3);
  const raw = centered.map((c) => {
    let x = 0;
    let y = 0;
    for (let i = 0; i < EMBED_DIMS; i++) {
      x += c[i] * pc1[i];
      y += c[i] * pc2[i];
    }
    return [x, y];
  });
  const maxAbs = Math.max(1e-6, ...raw.flatMap(([x, y]) => [Math.abs(x), Math.abs(y)]));
  return {
    coords: raw.map(([x, y]) => [Number((x / maxAbs).toFixed(4)), Number((y / maxAbs).toFixed(4))]),
    mean,
    pc1,
    pc2,
    maxAbs
  };
}

export class MekoLocalEngine {
  constructor(dbPath = ':memory:', opts = {}) {
    this.dbPath = dbPath;
    this.keepCallContents = opts.keepCallContents ?? true;
    this.localUserId = opts.localUserId ?? 'local-operator';
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath === ':memory:') {
      this.db.exec('PRAGMA foreign_keys = ON;');
    } else {
      // DELETE journal mode works reliably on Windows local NTFS AND SMB shares (WAL requires POSIX/local mmap).
      this.db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    }
    this.initSchema();
  }

  close() {
    this.db.close();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS datapacks (
        datapack_id TEXT PRIMARY KEY,
        datapack_name TEXT UNIQUE NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        grant_role TEXT NOT NULL DEFAULT 'owner',
        user_id TEXT NOT NULL,
        conversation_search_opt_out INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        datapack_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'system',
        actor_id TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        hash TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'add',
        promotion_action TEXT NOT NULL DEFAULT '',
        connector_id TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        embedding BLOB NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (datapack_id) REFERENCES datapacks(datapack_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS promoted_memories (
        id TEXT PRIMARY KEY,
        datapack_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'system',
        actor_id TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        hash TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'add',
        connector_id TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        embedding BLOB NOT NULL,
        promoted_by TEXT NOT NULL DEFAULT 'human_reviewer',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        promoted_at TEXT NOT NULL,
        promoted_to_kb_at TEXT,
        kb_chunk_id TEXT,
        FOREIGN KEY (datapack_id) REFERENCES datapacks(datapack_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS entities (
        entity_id TEXT PRIMARY KEY,
        datapack_id TEXT NOT NULL,
        entity_text TEXT NOT NULL,
        entity_type TEXT NOT NULL DEFAULT 'indicator',
        linked_memory_id TEXT NOT NULL,
        FOREIGN KEY (datapack_id) REFERENCES datapacks(datapack_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS memory_history (
        hist_id INTEGER PRIMARY KEY AUTOINCREMENT,
        datapack_id TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        action TEXT NOT NULL,
        previous_value TEXT,
        new_value TEXT,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT NOT NULL,
        datapack_id TEXT,
        agent_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (id)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        datapack_id TEXT,
        agent_id TEXT NOT NULL,
        input_text TEXT NOT NULL DEFAULT '',
        output_text TEXT NOT NULL DEFAULT '',
        reasoning TEXT NOT NULL DEFAULT '',
        plan TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        searchable INTEGER NOT NULL DEFAULT 0,
        embedding BLOB,
        created_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS kb_documents (
        document_id TEXT PRIMARY KEY,
        datapack_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'text/markdown',
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'completed',
        chunks_processed INTEGER NOT NULL DEFAULT 0,
        uploaded_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (datapack_id) REFERENCES datapacks(datapack_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS kb_chunks (
        id TEXT PRIMARY KEY,
        datapack_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        chunk_text TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        embedding BLOB NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (datapack_id) REFERENCES datapacks(datapack_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT PRIMARY KEY,
        datapack_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        content_base64 TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT 'meko_agent',
        stored_in TEXT NOT NULL DEFAULT 'db',
        created_at TEXT NOT NULL,
        last_read_at TEXT,
        UNIQUE (datapack_id, content_hash),
        FOREIGN KEY (datapack_id) REFERENCES datapacks(datapack_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS call_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        tool TEXT NOT NULL,
        datapack_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT '',
        credential TEXT NOT NULL DEFAULT 'client',
        client TEXT NOT NULL DEFAULT 'traillock',
        location TEXT NOT NULL DEFAULT '',
        ok INTEGER NOT NULL DEFAULT 1,
        error_code TEXT NOT NULL DEFAULT '',
        ms INTEGER NOT NULL DEFAULT 0,
        memory_n INTEGER NOT NULL DEFAULT 0,
        kb_n INTEGER NOT NULL DEFAULT 0,
        conversation_n INTEGER NOT NULL DEFAULT 0,
        score_high INTEGER NOT NULL DEFAULT 0,
        score_mid INTEGER NOT NULL DEFAULT 0,
        score_low INTEGER NOT NULL DEFAULT 0,
        tokens_sent INTEGER NOT NULL DEFAULT 0,
        tokens_saved INTEGER NOT NULL DEFAULT 0,
        tokens_if_raw INTEGER NOT NULL DEFAULT 0,
        steps_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE TABLE IF NOT EXISTS call_contents (
        call_id INTEGER PRIMARY KEY,
        args_json TEXT NOT NULL,
        reply_json TEXT NOT NULL,
        cut INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (call_id) REFERENCES call_log(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS questions (
        datapack_id TEXT NOT NULL,
        key TEXT NOT NULL,
        query TEXT NOT NULL,
        latest_quality TEXT NOT NULL,
        latest_tool TEXT NOT NULL,
        latest_results INTEGER NOT NULL DEFAULT 0,
        top_score REAL,
        top_raw REAL,
        asks INTEGER NOT NULL DEFAULT 1,
        agents_json TEXT NOT NULL DEFAULT '[]',
        conversations_json TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL DEFAULT 'open',
        first_at TEXT NOT NULL,
        last_at TEXT NOT NULL,
        answered_at TEXT,
        person_dismissed_at TEXT,
        person_taught_at TEXT,
        agent_dismissed_at TEXT,
        agent_taught_at TEXT,
        taught_json TEXT,
        dismissal_json TEXT,
        PRIMARY KEY (datapack_id, key)
      );

      CREATE TABLE IF NOT EXISTS question_asks (
        ask_id INTEGER PRIMARY KEY AUTOINCREMENT,
        datapack_id TEXT NOT NULL,
        key TEXT NOT NULL,
        query TEXT NOT NULL,
        quality TEXT NOT NULL,
        tool TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT '',
        result_count INTEGER NOT NULL DEFAULT 0,
        top_score REAL,
        top_raw REAL,
        at TEXT NOT NULL
      );

      -- TrailLock domain tables (mirrored in sql/yugabyte_schema.sql)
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

  _recordCall({
    tool, datapack_id = '', agent_id = 'meko_agent', conversation_id = '',
    ok = true, error_code = '', ms = 0, memory_n = 0, kb_n = 0, conversation_n = 0,
    score_high = 0, score_mid = 0, score_low = 0,
    tokens_sent = 0, tokens_saved = 0, tokens_if_raw = 0,
    steps = [], args = {}, reply = {}
  }) {
    const at = nowIso();
    const res = this.db.prepare(`
      INSERT INTO call_log (
        at, tool, datapack_id, agent_id, conversation_id, ok, error_code, ms,
        memory_n, kb_n, conversation_n, score_high, score_mid, score_low,
        tokens_sent, tokens_saved, tokens_if_raw, steps_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      at, tool, datapack_id, agent_id, conversation_id, ok ? 1 : 0, error_code, Math.max(0, Math.round(ms)),
      memory_n, kb_n, conversation_n, score_high, score_mid, score_low,
      tokens_sent, tokens_saved, tokens_if_raw, JSON.stringify(steps)
    );
    const callId = Number(res.lastInsertRowid);
    if (this.keepCallContents) {
      const aStr = JSON.stringify(args);
      const rStr = JSON.stringify(reply);
      const maxLen = 65536;
      const cut = aStr.length > maxLen || rStr.length > maxLen ? 1 : 0;
      this.db.prepare(`
        INSERT INTO call_contents (call_id, args_json, reply_json, cut, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(callId, aStr.slice(0, maxLen), rStr.slice(0, maxLen), cut, at);
    }
    return callId;
  }

  _recordGapIfPoor({ datapack_id, query, tool, agent_id, conversation_id, kbItems, memItems, convHits, filtered }) {
    if (filtered || agent_id === 'meko_web_ui' || !datapack_id || !query) return;
    const key = String(query).toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 1000);
    if (!key) return;
    const total = kbItems.length + memItems.length + convHits.length;
    const topScore = memItems.length ? Math.max(...memItems.map((m) => m.score ?? 1)) : null;
    const topRaw = memItems.length ? Math.max(...memItems.map((m) => m.raw_similarity_score ?? 0)) : null;
    const at = nowIso();

    let quality = null;
    if (total === 0) {
      quality = 'empty';
    } else if (kbItems.length === 0 && convHits.length === 0 && memItems.every((m) => (m.score ?? 1) < WEAK_MEMORY_SCORE)) {
      quality = 'weak';
    }

    const existing = this.db.prepare(`SELECT * FROM questions WHERE datapack_id = ? AND key = ?`).get(datapack_id, key);
    if (!quality) {
      if (existing) {
        this.db.prepare(`UPDATE questions SET answered_at = ? WHERE datapack_id = ? AND key = ?`).run(at, datapack_id, key);
      }
      return;
    }

    this.db.prepare(`
      INSERT INTO question_asks (datapack_id, key, query, quality, tool, agent_id, conversation_id, result_count, top_score, top_raw, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(datapack_id, key, String(query).slice(0, 1000), quality, tool, agent_id, conversation_id || '', total, topScore, topRaw, at);

    if (!existing) {
      this.db.prepare(`
        INSERT INTO questions (
          datapack_id, key, query, latest_quality, latest_tool, latest_results,
          top_score, top_raw, asks, agents_json, conversations_json, state, first_at, last_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'open', ?, ?)
      `).run(
        datapack_id, key, String(query).slice(0, 1000), quality, tool, total, topScore, topRaw,
        JSON.stringify([agent_id]), JSON.stringify(conversation_id ? [conversation_id] : []), at, at
      );
    } else {
      const agents = [...new Set([agent_id, ...JSON.parse(existing.agents_json)])].slice(0, 20);
      const convs = [...new Set([...(conversation_id ? [conversation_id] : []), ...JSON.parse(existing.conversations_json)])].slice(0, 20);
      this.db.prepare(`
        UPDATE questions
        SET query = ?, latest_quality = ?, latest_tool = ?, latest_results = ?,
            top_score = ?, top_raw = ?, asks = asks + 1, agents_json = ?, conversations_json = ?,
            state = 'open', last_at = ?
        WHERE datapack_id = ? AND key = ?
      `).run(
        String(query).slice(0, 1000), quality, tool, total, topScore, topRaw,
        JSON.stringify(agents), JSON.stringify(convs), at, datapack_id, key
      );
    }
  }

  _requireDatapack(datapack_id) {
    if (!datapack_id) return null;
    return this.db.prepare(`SELECT * FROM datapacks WHERE datapack_id = ?`).get(datapack_id) || null;
  }

  _kbChunkCount(datapack_id) {
    const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM kb_chunks WHERE datapack_id = ?`).get(datapack_id);
    return Number(row?.cnt || 0);
  }

  datapackCreate({ name, description = '' }) {
    const t0 = performance.now();
    const trimmed = String(name || '').trim();
    if (trimmed.length < 3 || trimmed.length > 60 || /[<>]/.test(trimmed)) {
      return { error: 'VALIDATION_ERROR', detail: 'name must be 3-60 characters without HTML' };
    }
    const existing = this.db.prepare(`SELECT * FROM datapacks WHERE datapack_name = ?`).get(trimmed);
    if (existing) {
      return { datapack_id: existing.datapack_id, agent_id: 'meko_agent', name: existing.datapack_name, already_exists: true };
    }
    const id = crypto.randomUUID();
    const at = nowIso();
    this.db.prepare(`
      INSERT INTO datapacks (datapack_id, datapack_name, description, grant_role, user_id, created_at, updated_at)
      VALUES (?, ?, ?, 'owner', ?, ?, ?)
    `).run(id, trimmed, description, this.localUserId, at, at);
    const reply = { datapack_id: id, agent_id: 'meko_agent', name: trimmed };
    this._recordCall({ tool: 'datapack_create', datapack_id: id, ms: performance.now() - t0, args: { name: trimmed, description }, reply });
    return reply;
  }

  datapackList({ query = '', limit = 50 } = {}) {
    const rows = this.db.prepare(`SELECT * FROM datapacks ORDER BY created_at DESC LIMIT ?`).all(limit);
    const q = String(query || '').toLowerCase();
    return rows
      .filter((r) => !q || r.datapack_name.toLowerCase().includes(q) || r.description.toLowerCase().includes(q))
      .map((r) => ({
        datapack_id: r.datapack_id,
        datapack_name: r.datapack_name,
        description: r.description,
        grant: r.grant_role,
        user_id: r.user_id,
        created_at: r.created_at,
        updated_at: r.updated_at
      }));
  }

  datapackDescribe({ datapack_id }) {
    const dp = this._requireDatapack(datapack_id);
    if (!dp) return { error: 'datapack_access_denied', detail: 'Datapack not found' };
    const memTotal = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE datapack_id = ?`).get(datapack_id).c);
    const learnings = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE datapack_id = ? AND promotion_action = ''`).get(datapack_id).c);
    const promoted = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM promoted_memories WHERE datapack_id = ?`).get(datapack_id).c);
    const kbChunks = this._kbChunkCount(datapack_id);
    const kbDocs = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM kb_documents WHERE datapack_id = ?`).get(datapack_id).c);
    const convs = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM conversations WHERE datapack_id = ?`).get(datapack_id).c);
    return {
      datapack_id: dp.datapack_id,
      datapack_name: dp.datapack_name,
      description: dp.description,
      grant: dp.grant_role,
      user_id: dp.user_id,
      memory_count: memTotal,
      learnings_count: learnings,
      collective_memory_count: promoted,
      knowledge_count: kbChunks,
      knowledge_chunk_count: kbChunks,
      knowledge_base_file_count: kbDocs > 0 ? 1 : 0,
      kb_document_count: kbDocs,
      shared_knowledge_count: promoted + (kbDocs > 0 ? 1 : 0),
      conversation_count: convs,
      conversation_search_opt_out: Boolean(dp.conversation_search_opt_out),
      project: null,
      folder: null,
      path: null
    };
  }

  conversationCreate({ datapack_id, agent_id = 'meko_agent', session_id = '', title = '', metadata = {} }) {
    const t0 = performance.now();
    const dp = this._requireDatapack(datapack_id);
    if (!dp) return { error: 'datapack_access_denied', detail: 'Datapack not found' };
    const id = normalizeConversationId(session_id || crypto.randomBytes(16).toString('hex'));
    const existing = this.db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(id);
    if (existing) {
      if (existing.agent_id !== agent_id) {
        return { error: 'agent_id_mismatch', detail: `Conversation owned by ${existing.agent_id}` };
      }
      return {
        id: existing.id,
        agent_id: existing.agent_id,
        user_id: existing.user_id,
        app_id: null,
        run_id: existing.run_id,
        title: existing.title,
        metadata: JSON.parse(existing.metadata_json),
        created_at: existing.created_at,
        updated_at: existing.updated_at
      };
    }
    const at = nowIso();
    this.db.prepare(`
      INSERT INTO conversations (id, datapack_id, agent_id, user_id, session_id, run_id, title, metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, datapack_id, agent_id, this.localUserId, session_id || id, id, String(title || ''), JSON.stringify(metadata || {}), at, at);
    const reply = { id, agent_id, user_id: this.localUserId, app_id: null, run_id: id, title: String(title || ''), metadata: metadata || {}, created_at: at, updated_at: at };
    this._recordCall({ tool: 'conversation_create', datapack_id, agent_id, conversation_id: id, ms: performance.now() - t0, args: { datapack_id, agent_id, session_id, title }, reply });
    return reply;
  }

  conversationAddMessage({ datapack_id, conversation_id, agent_id = 'meko_agent', input = '', output = '', reasoning = '', plan = '', metadata = {}, seed = '' }) {
    const t0 = performance.now();
    const cid = normalizeConversationId(conversation_id);
    const conv = this.db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(cid);
    if (!conv) return { error: 'not_found', detail: 'no such conversation' };
    if (conv.agent_id !== agent_id) return { error: 'agent_id_mismatch', detail: `Conversation owned by ${conv.agent_id}` };

    const msgId = normalizeMessageId(seed || `${cid}:${input}:${output}:${Date.now()}:${Math.random()}`);
    const existing = this.db.prepare(`SELECT id FROM messages WHERE id = ?`).get(msgId);
    if (existing) {
      return { status: 'accepted', message_id: msgId, conversation_id: cid, deduplicated: true };
    }
    const dp = conv.datapack_id ? this._requireDatapack(conv.datapack_id) : null;
    const substantive = String(input).length >= 40 || String(output).length >= 40;
    const searchable = substantive && dp && !dp.conversation_search_opt_out ? 1 : 0;
    const combined = `${input}\n${output}\n${reasoning}`.trim();
    const emb = searchable ? vecToBlob(embedLocal(combined)) : null;
    const at = nowIso();
    this.db.prepare(`
      INSERT INTO messages (id, conversation_id, datapack_id, agent_id, input_text, output_text, reasoning, plan, metadata_json, searchable, embedding, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(msgId, cid, conv.datapack_id, agent_id, String(input), String(output), String(reasoning), String(plan), JSON.stringify(metadata || {}), searchable, emb, at);
    this.db.prepare(`UPDATE conversations SET updated_at = ? WHERE id = ?`).run(at, cid);
    const reply = {
      status: 'accepted',
      message_id: msgId,
      conversation_id: cid,
      ...(substantive && !searchable ? { conversation_search_skipped: dp?.conversation_search_opt_out ? 'opt_out' : 'no_datapack' } : {})
    };
    this._recordCall({
      tool: 'conversation_add_message',
      datapack_id: datapack_id || conv.datapack_id || '',
      agent_id,
      conversation_id: cid,
      ms: performance.now() - t0,
      args: { conversation_id: cid, agent_id, input_len: String(input).length, reasoning_present: Boolean(reasoning) },
      reply
    });
    return reply;
  }

  conversationGet({ conversation_id, include_messages = true }) {
    const cid = normalizeConversationId(conversation_id);
    const conv = this.db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(cid);
    if (!conv) return { error: 'not_found', detail: 'no such conversation' };
    const msgs = include_messages
      ? this.db.prepare(`SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC`).all(cid)
      : [];
    const cnt = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ?`).get(cid).c);
    const calls = this.db.prepare(`
      SELECT id, at, tool, agent_id, ok, error_code, ms, memory_n, kb_n, conversation_n,
             score_high, score_mid, score_low, tokens_sent, tokens_saved, tokens_if_raw, steps_json
      FROM call_log
      WHERE conversation_id = ? AND tool NOT IN ('conversation_create', 'conversation_add_message')
      ORDER BY at ASC
    `).all(cid).map((c) => ({ ...c, ok: Boolean(c.ok), steps: JSON.parse(c.steps_json || '[]') }));
    return {
      id: conv.id,
      datapack_id: conv.datapack_id,
      agent_id: conv.agent_id,
      user_id: conv.user_id,
      title: conv.title,
      metadata: JSON.parse(conv.metadata_json),
      message_count: cnt,
      created_at: conv.created_at,
      updated_at: conv.updated_at,
      messages: msgs.map((m) => ({
        id: m.id,
        agent_id: m.agent_id,
        input: m.input_text,
        output: m.output_text,
        reasoning: m.reasoning,
        plan: m.plan,
        metadata: JSON.parse(m.metadata_json),
        searchable: Boolean(m.searchable),
        created_at: m.created_at
      })),
      calls
    };
  }

  conversationList({ datapack_id, limit = 50, offset = 0 }) {
    const dp = this._requireDatapack(datapack_id);
    if (!dp) return { error: 'datapack_access_denied', detail: 'Datapack not found' };
    const rows = this.db.prepare(`
      SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS msg_count
      FROM conversations c WHERE c.datapack_id = ?
      ORDER BY c.updated_at DESC LIMIT ? OFFSET ?
    `).all(datapack_id, Math.min(200, limit), offset);
    return {
      datapack_id,
      datapack_name: dp.datapack_name,
      langfuse_project_id: null,
      limit,
      offset,
      has_more: rows.length >= limit,
      conversations: rows.map((r) => ({
        id: r.id,
        agent_id: r.agent_id,
        title: r.title,
        message_count: Number(r.msg_count),
        metadata: JSON.parse(r.metadata_json),
        created_at: r.created_at,
        updated_at: r.updated_at
      }))
    };
  }

  memoryAdd({ datapack_id, text, agent_id = 'meko_agent', conversation_id = '', role = 'system', actor_id = '', metadata = {}, source = 'add' }) {
    const t0 = performance.now();
    const dp = this._requireDatapack(datapack_id);
    if (!dp) return { error: 'datapack_access_denied', detail: 'Datapack not found' };
    const body = String(text || '').trim();
    if (!body) return { error: 'messages_missing', detail: 'text is required' };
    const id = crypto.randomUUID();
    const cid = conversation_id ? normalizeConversationId(conversation_id) : '';
    const hash = sha256Hex(body);
    const emb = embedLocal(body);
    const at = nowIso();

    this.db.prepare(`
      INSERT INTO memories (id, datapack_id, user_id, agent_id, conversation_id, role, actor_id, text, hash, source, promotion_action, metadata_json, embedding, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)
    `).run(id, datapack_id, this.localUserId, agent_id, cid, role, actor_id || agent_id, body, hash, source, JSON.stringify(metadata || {}), vecToBlob(emb), at, at);

    const ents = extractEntities(body);
    const insertEnt = this.db.prepare(`INSERT INTO entities (entity_id, datapack_id, entity_text, entity_type, linked_memory_id) VALUES (?, ?, ?, 'indicator', ?)`);
    for (const e of ents) {
      insertEnt.run(crypto.randomUUID(), datapack_id, e, id);
    }
    this.db.prepare(`
      INSERT INTO memory_history (datapack_id, memory_id, action, previous_value, new_value, created_at, updated_at)
      VALUES (?, ?, 'ADD', NULL, ?, ?, ?)
    `).run(datapack_id, id, body, at, at);

    const reply = { results: [{ id, memory: body, event: 'ADD', actor_id: actor_id || agent_id, role }] };
    this._recordCall({
      tool: 'memory_add',
      datapack_id,
      agent_id,
      conversation_id: cid,
      ms: performance.now() - t0,
      memory_n: 1,
      steps: [{ step: 'embed_and_store', ms: Math.max(1, Math.round(performance.now() - t0)), n: 1, ids: [id] }],
      args: { datapack_id, agent_id, conversation_id: cid, text: body, metadata },
      reply
    });
    return reply;
  }

  _searchMemoriesCore({ datapack_id, query, limit = 8, filters = null, applyFloor = true, run_id = '' }) {
    const t0 = performance.now();
    const rows = this.db.prepare(`SELECT * FROM memories WHERE datapack_id = ?`).all(datapack_id);
    const candidates = rows
      .map((r) => ({ ...r, metadata: JSON.parse(r.metadata_json || '{}') }))
      .filter((r) => (!run_id || r.conversation_id === normalizeConversationId(run_id)))
      .filter((r) => (!filters || matchesFilterObject(r, filters)));

    if (!candidates.length) return { items: [], ms: Math.round(performance.now() - t0) };

    const qVec = embedLocal(query);
    const qTerms = tokenize(query);
    const qEnts = new Set(extractEntities(query));
    const bm25Map = computeBm25Map(qTerms, candidates);

    const entRows = this.db.prepare(`SELECT linked_memory_id, entity_text FROM entities WHERE datapack_id = ?`).all(datapack_id);
    const entByMem = new Map();
    for (const er of entRows) {
      if (!entByMem.has(er.linked_memory_id)) entByMem.set(er.linked_memory_id, new Set());
      entByMem.get(er.linked_memory_id).add(er.entity_text);
    }

    const scored = [];
    for (const r of candidates) {
      const rawSim = cosineSim(qVec, blobToVec(r.embedding));
      if (applyFloor && rawSim < MEMORY_COSINE_FLOOR) continue;
      const bm = bm25Map.get(r.id)?.norm || 0;
      const mEnts = entByMem.get(r.id) || new Set();
      let shared = 0;
      for (const qe of qEnts) if (mEnts.has(qe)) shared++;
      const boost = shared > 0 ? Math.min(0.95, 0.45 + 0.25 * (shared - 1)) : 0;
      const score = mekoFuseScore(rawSim, bm, boost);
      // Drop weak irrelevant background noise on auto context_search (mirrors real relevance gating).
      if (!applyFloor && score < 0.42 && shared === 0) continue;
      scored.push({
        id: r.id,
        memory: r.text,
        hash: r.hash,
        score: Number(score.toFixed(4)),
        raw_similarity_score: Number(rawSim.toFixed(4)),
        bm25_norm: Number(bm.toFixed(4)),
        entity_boost: Number(boost.toFixed(4)),
        promotion_action: r.promotion_action,
        created_at: r.created_at,
        updated_at: r.updated_at,
        user_id: r.user_id,
        agent_id: r.agent_id,
        run_id: r.conversation_id,
        role: r.role,
        metadata: r.metadata
      });
    }
    scored.sort((a, b) => b.score - a.score || b.raw_similarity_score - a.raw_similarity_score);
    return { items: scored.slice(0, limit), ms: Math.max(1, Math.round(performance.now() - t0)) };
  }

  _searchKbCore({ datapack_id, query, limit = 5 }) {
    const t0 = performance.now();
    const rows = this.db.prepare(`SELECT * FROM kb_chunks WHERE datapack_id = ?`).all(datapack_id);
    if (!rows.length) return { items: [], ms: Math.round(performance.now() - t0) };
    const qVec = embedLocal(query);
    const qTerms = tokenize(query);
    const bm25Map = computeBm25Map(qTerms, rows.map((r) => ({ id: r.id, text: r.chunk_text })));
    const scored = [];
    for (const r of rows) {
      const sim = cosineSim(qVec, blobToVec(r.embedding));
      const distance = Number((1 - sim).toFixed(4));
      const bm = bm25Map.get(r.id)?.norm || 0;
      const hybridScore = mekoFuseScore(sim, bm, 0);
      // Match real Meko cutoff (api.md#context_search): cosine distance <= 0.60, or strong hybrid/keyword rerank match.
      if (distance > 0.60 && bm < 0.55) continue;
      if (hybridScore < 0.32) continue;
      const matchType = sim >= 0.4 && bm >= 0.25 ? 'hybrid' : (bm >= 0.25 ? 'keyword' : 'vector');
      scored.push({
        id: r.id,
        chunk_text: r.chunk_text,
        document_id: r.document_id,
        metadata_filters: JSON.parse(r.metadata_json || '{}'),
        distance,
        match_type: matchType,
        score: Number(hybridScore.toFixed(4)),
        rerank_score: Number(Math.min(1, hybridScore * 1.04).toFixed(4))
      });
    }
    scored.sort((a, b) => b.score - a.score || a.distance - b.distance);
    return { items: scored.slice(0, limit).map((item, idx) => ({ ...item, rank: idx + 1 })), ms: Math.max(1, Math.round(performance.now() - t0)) };
  }

  _searchConversationsCore({ datapack_id, query, exclude_conversation_id = '', limit = 5 }) {
    const t0 = performance.now();
    const excludeCid = exclude_conversation_id ? normalizeConversationId(exclude_conversation_id) : '';
    const rows = this.db.prepare(`
      SELECT * FROM messages WHERE datapack_id = ? AND searchable = 1 AND embedding IS NOT NULL
    `).all(datapack_id).filter((r) => !excludeCid || r.conversation_id !== excludeCid);
    if (!rows.length) return { hits: [], thread: [], ms: Math.round(performance.now() - t0) };

    const qVec = embedLocal(query);
    const hits = [];
    for (const r of rows) {
      const sim = cosineSim(qVec, blobToVec(r.embedding));
      const distance = Number((1 - sim).toFixed(4));
      // Match real Meko conversation search cutoff (context-engine.md): max_distance = 0.60.
      if (distance > 0.60) continue;
      hits.push({
        id: r.id,
        conversation_id: r.conversation_id,
        agent_id: r.agent_id,
        text: `${r.input_text} -> ${r.output_text}`.slice(0, 320),
        distance,
        score: Number(sim.toFixed(4)),
        created_at: r.created_at
      });
    }
    hits.sort((a, b) => a.distance - b.distance);
    const topHits = hits.slice(0, limit);
    const convIds = [...new Set(topHits.map((h) => h.conversation_id))].slice(0, 3);
    const thread = convIds.length
      ? this.db.prepare(`
          SELECT id, conversation_id, agent_id, input_text, output_text, reasoning, created_at
          FROM messages
          WHERE conversation_id IN (${convIds.map(() => '?').join(',')})
          ORDER BY created_at ASC LIMIT 12
        `).all(...convIds)
      : [];
    return { hits: topHits, thread, ms: Math.max(1, Math.round(performance.now() - t0)) };
  }

  contextSearch({ datapack_id, query, agent_id = 'meko_agent', conversation_id = '', limit = 5, force_source = 'auto', filters = null }) {
    const t0 = performance.now();
    const dp = this._requireDatapack(datapack_id);
    if (!dp) return { error: 'datapack_access_denied', detail: 'Datapack not found' };
    const cid = conversation_id ? normalizeConversationId(conversation_id) : '';
    const allowed = ['auto', 'memory', 'knowledge_base', 'conversation'];
    if (!allowed.includes(force_source)) {
      return { error: 'invalid_force_source', detail: `force_source must be one of ${allowed.join(', ')}` };
    }

    const wantMem = force_source === 'auto' || force_source === 'memory';
    const wantKb = force_source === 'auto' || force_source === 'knowledge_base';
    const wantConv = (force_source === 'auto' || force_source === 'conversation') && !dp.conversation_search_opt_out;

    const memRes = wantMem
      ? this._searchMemoriesCore({ datapack_id, query, limit, filters, applyFloor: force_source === 'memory' })
      : { items: [], ms: 0 };
    const kbRes = wantKb
      ? this._searchKbCore({ datapack_id, query, limit: Math.min(4, limit) })
      : { items: [], ms: 0 };
    const convRes = wantConv
      ? this._searchConversationsCore({ datapack_id, query, exclude_conversation_id: cid, limit: Math.min(4, limit) })
      : { hits: [], thread: [], ms: 0 };

    const kbCount = this._kbChunkCount(datapack_id);
    const baseline = kbCount > 0 ? kbCount * TOKENS_PER_KB_RESULT : EMPTY_KB_BASELINE_TOKENS;
    const sent =
      kbRes.items.length * TOKENS_PER_KB_RESULT +
      memRes.items.length * TOKENS_PER_MEMORY_RESULT +
      (convRes.hits.length > 0 ? TOKENS_PER_CONV_BUCKET : 0);
    const saved = Math.max(0, baseline - sent);
    const savingsPct = baseline > 0 ? Number(((saved / baseline) * 100).toFixed(1)) : 0;

    let high = 0; let mid = 0; let low = 0;
    const allScores = [
      ...memRes.items.map((m) => m.score),
      ...kbRes.items.map((k) => k.score),
      ...convRes.hits.map((c) => c.score)
    ];
    for (const s of allScores) {
      if (s >= 0.75) high++;
      else if (s >= 0.5) mid++;
      else low++;
    }

    const steps = [];
    if (wantMem) steps.push({ step: 'memory_search', ms: memRes.ms, n: memRes.items.length, ids: memRes.items.map((m) => m.id) });
    if (wantKb) steps.push({ step: 'knowledgebase_search', ms: kbRes.ms, n: kbRes.items.length, ids: kbRes.items.map((k) => k.id) });
    if (wantConv) steps.push({ step: 'conversation_search', ms: convRes.ms, n: convRes.hits.length, ids: convRes.hits.map((c) => c.id) });

    const reply = {
      results: {
        knowledge_base: wantKb ? kbRes.items : null,
        memory: wantMem ? memRes.items : null,
        conversation: wantConv ? { hits: convRes.hits, thread: convRes.thread } : null
      },
      token_savings: {
        tokens_sent: sent,
        tokens_saved: saved,
        tokens_if_raw: baseline,
        saved_pct: savingsPct,
        breakdown: {
          knowledge_base: kbRes.items.length * TOKENS_PER_KB_RESULT,
          memory: memRes.items.length * TOKENS_PER_MEMORY_RESULT,
          conversation: convRes.hits.length > 0 ? TOKENS_PER_CONV_BUCKET : 0
        }
      }
    };

    this._recordCall({
      tool: 'context_search',
      datapack_id,
      agent_id,
      conversation_id: cid,
      ms: performance.now() - t0,
      memory_n: memRes.items.length,
      kb_n: kbRes.items.length,
      conversation_n: convRes.hits.length,
      score_high: high,
      score_mid: mid,
      score_low: low,
      tokens_sent: sent,
      tokens_saved: saved,
      tokens_if_raw: baseline,
      steps,
      args: { datapack_id, query, agent_id, conversation_id: cid, limit, force_source, filters },
      reply
    });

    this._recordGapIfPoor({
      datapack_id,
      query,
      tool: 'context_search',
      agent_id,
      conversation_id: cid,
      kbItems: kbRes.items,
      memItems: memRes.items,
      convHits: convRes.hits,
      filtered: Boolean(filters)
    });

    return reply;
  }

  memorySearch({ datapack_id, query, agent_id = 'meko_agent', conversation_id = '', limit = 8, run_id = '', filters = null }) {
    const t0 = performance.now();
    const dp = this._requireDatapack(datapack_id);
    if (!dp) return { error: 'datapack_access_denied', detail: 'Datapack not found' };
    const memRes = this._searchMemoriesCore({ datapack_id, query, limit, filters, applyFloor: true, run_id });
    let high = 0; let mid = 0; let low = 0;
    for (const m of memRes.items) {
      if (m.score >= 0.75) high++;
      else if (m.score >= 0.5) mid++;
      else low++;
    }
    const reply = { results: memRes.items };
    this._recordCall({
      tool: 'memory_search',
      datapack_id,
      agent_id,
      conversation_id: conversation_id ? normalizeConversationId(conversation_id) : '',
      ms: performance.now() - t0,
      memory_n: memRes.items.length,
      score_high: high,
      score_mid: mid,
      score_low: low,
      steps: [{ step: 'memory_search', ms: memRes.ms, n: memRes.items.length, ids: memRes.items.map((m) => m.id) }],
      args: { datapack_id, query, agent_id, filters },
      reply
    });
    this._recordGapIfPoor({
      datapack_id,
      query,
      tool: 'memory_search',
      agent_id,
      conversation_id: conversation_id ? normalizeConversationId(conversation_id) : '',
      kbItems: [],
      memItems: memRes.items,
      convHits: [],
      filtered: Boolean(filters)
    });
    return reply;
  }

  memoryGetAll({ datapack_id, promoted = false, scope = 'memories', limit = 50, q = '' }) {
    const needle = String(q || '').toLowerCase();
    if (promoted) {
      const rows = this.db.prepare(`SELECT * FROM promoted_memories WHERE datapack_id = ? ORDER BY promoted_at DESC LIMIT ?`).all(datapack_id, Math.min(200, limit));
      const filtered = needle ? rows.filter((r) => r.text.toLowerCase().includes(needle)) : rows;
      return {
        criteria: 'promoted',
        promoted_memories: filtered.map((r) => ({
          id: r.id,
          conversation_id: r.conversation_id,
          agent_id: r.agent_id,
          data: r.text,
          promoted_by: r.promoted_by,
          kb_chunk_id: r.kb_chunk_id,
          metadata: JSON.parse(r.metadata_json || '{}'),
          created_at: r.created_at,
          promoted_to_kb_at: r.promoted_to_kb_at
        })),
        total: filtered.length,
        page: 1,
        page_size: limit,
        total_pages: 1
      };
    }
    const sql = scope === 'learnings'
      ? `SELECT * FROM memories WHERE datapack_id = ? AND promotion_action = '' ORDER BY created_at DESC LIMIT ?`
      : `SELECT * FROM memories WHERE datapack_id = ? ORDER BY created_at DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(datapack_id, Math.min(200, limit));
    const filtered = needle ? rows.filter((r) => r.text.toLowerCase().includes(needle)) : rows;
    return {
      criteria: scope,
      memories: filtered.map((r) => ({
        id: r.id,
        data: r.text,
        agent_id: r.agent_id,
        conversation_id: r.conversation_id,
        user_id: r.user_id,
        promotion_action: r.promotion_action,
        source: r.source,
        metadata: JSON.parse(r.metadata_json || '{}'),
        created_at: r.created_at,
        is_mine: r.user_id === this.localUserId
      })),
      top_k: 0,
      total: filtered.length,
      page: 1,
      page_size: limit,
      total_pages: 1
    };
  }

  keepAsMemory({ datapack_id, memory_ids = [], agent_id = 'meko_web_ui' }) {
    const updated = [];
    const notFound = [];
    const at = nowIso();
    for (const rawId of memory_ids) {
      if (!isUuidLike(rawId)) { notFound.push(rawId); continue; }
      const id = formatUuid(rawId);
      const row = this.db.prepare(`SELECT * FROM memories WHERE id = ? AND datapack_id = ?`).get(id, datapack_id);
      if (!row) { notFound.push(rawId); continue; }
      this.db.prepare(`UPDATE memories SET promotion_action = 'keep_as_memory', updated_at = ? WHERE id = ?`).run(at, id);
      updated.push(id);
    }
    const reply = { kept_ids: updated, not_found_ids: notFound };
    this._recordCall({ tool: 'keep_as_memory', datapack_id, agent_id, memory_n: updated.length, args: { datapack_id, memory_ids }, reply });
    return reply;
  }

  /**
   * Real Meko memory_promote semantics (api.md#learnings-promotion-and-artifacts):
   * - Only learnings (promotion_action === '') can be promoted; kept memories return in not_found_ids.
   * - Moves row into promoted_memories, deletes from memories (and unlinks entities),
   *   and creates a KB chunk with the memory's own embedding + promoted_to_kb_at.
   */
  memoryPromote({ datapack_id, memory_ids = [], agent_id = 'meko_agent', promoted_by = 'human_reviewer', conversation_id = '' }) {
    const t0 = performance.now();
    if (!Array.isArray(memory_ids) || memory_ids.length === 0) {
      return { error: 'memory_ids_required', detail: 'memory_ids array is required' };
    }
    const seen = new Set();
    const inserted_ids = [];
    const updated_ids = [];
    const not_found_ids = [];
    const kb_chunk_ids = [];
    const at = nowIso();

    this.db.exec('BEGIN');
    try {
      for (const rawId of memory_ids) {
        if (!isUuidLike(rawId)) {
          return { error: 'invalid_memory_id', detail: `${rawId} is not a valid UUID` };
        }
        const id = formatUuid(rawId);
        if (seen.has(id)) continue;
        seen.add(id);

        const existingPromoted = this.db.prepare(`SELECT id FROM promoted_memories WHERE id = ? AND datapack_id = ?`).get(id, datapack_id);
        if (existingPromoted) {
          updated_ids.push(id);
          continue;
        }
        const row = this.db.prepare(`SELECT * FROM memories WHERE id = ? AND datapack_id = ? AND user_id = ?`).get(id, datapack_id, this.localUserId);
        // Kept memories (keep_as_memory) are intentionally NOT eligible for promotion (real Meko rule).
        if (!row || row.promotion_action === 'keep_as_memory') {
          not_found_ids.push(id);
          continue;
        }

        const chunkId = crypto.randomUUID();
        this.db.prepare(`
          INSERT INTO promoted_memories (
            id, datapack_id, user_id, agent_id, conversation_id, role, actor_id,
            text, hash, source, connector_id, metadata_json, embedding, promoted_by,
            created_at, updated_at, promoted_at, promoted_to_kb_at, kb_chunk_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          row.id, row.datapack_id, row.user_id, row.agent_id, row.conversation_id, row.role, row.actor_id,
          row.text, row.hash, row.source, row.connector_id, row.metadata_json, row.embedding, promoted_by,
          row.created_at, at, at, at, chunkId
        );

        this.db.prepare(`
          INSERT INTO kb_chunks (id, datapack_id, document_id, chunk_index, chunk_text, metadata_json, embedding, created_at)
          VALUES (?, ?, ?, 0, ?, ?, ?, ?)
        `).run(
          chunkId,
          datapack_id,
          row.conversation_id || row.id,
          row.text,
          JSON.stringify({ source: 'memory', agent_id: row.agent_id, memory_id: row.id, promoted_by }),
          row.embedding,
          at
        );

        this.db.prepare(`DELETE FROM entities WHERE linked_memory_id = ?`).run(id);
        this.db.prepare(`DELETE FROM memories WHERE id = ?`).run(id);
        this.db.prepare(`
          INSERT INTO memory_history (datapack_id, memory_id, action, previous_value, new_value, is_deleted, created_at, updated_at)
          VALUES (?, ?, 'PROMOTE', ?, ?, 0, ?, ?)
        `).run(datapack_id, id, row.text, `promoted_to_kb:${chunkId}`, at, at);

        inserted_ids.push(id);
        kb_chunk_ids.push(chunkId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const reply = { inserted_ids, updated_ids, not_found_ids, kb_chunk_ids };
    this._recordCall({
      tool: 'memory_promote',
      datapack_id,
      agent_id,
      conversation_id: conversation_id ? normalizeConversationId(conversation_id) : '',
      ms: performance.now() - t0,
      memory_n: inserted_ids.length,
      kb_n: kb_chunk_ids.length,
      steps: [{ step: 'promote_and_index_kb', ms: Math.max(1, Math.round(performance.now() - t0)), n: inserted_ids.length, ids: inserted_ids }],
      args: { datapack_id, memory_ids, promoted_by },
      reply
    });
    return reply;
  }

  kbUploadInline({ datapack_id, filename, content, content_type = 'text/markdown', metadata = {}, agent_id = 'meko_agent' }) {
    const t0 = performance.now();
    const dp = this._requireDatapack(datapack_id);
    if (!dp) return { error: 'datapack_access_denied', detail: 'Datapack not found' };
    const text = String(content || '');
    const sha256 = sha256Hex(text);
    const existing = this.db.prepare(`SELECT * FROM kb_documents WHERE datapack_id = ? AND sha256 = ?`).get(datapack_id, sha256);
    if (existing) {
      return { datapack_id, document_id: existing.document_id, already_uploaded: true, existing_filename: existing.filename, chunks_processed: existing.chunks_processed };
    }
    const docId = crypto.randomUUID();
    const at = nowIso();
    // Chunk on double newline or ~900 chars.
    const rawParts = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    const chunks = [];
    for (const p of rawParts) {
      if (p.length <= 900) chunks.push(p);
      else {
        for (let i = 0; i < p.length; i += 800) chunks.push(p.slice(i, i + 900));
      }
    }
    this.db.prepare(`
      INSERT INTO kb_documents (document_id, datapack_id, filename, content_type, sha256, size_bytes, status, chunks_processed, uploaded_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?)
    `).run(docId, datapack_id, filename, content_type, sha256, Buffer.byteLength(text, 'utf8'), chunks.length, at, at);

    const insertChunk = this.db.prepare(`
      INSERT INTO kb_chunks (id, datapack_id, document_id, chunk_index, chunk_text, metadata_json, embedding, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    chunks.forEach((ch, idx) => {
      insertChunk.run(crypto.randomUUID(), datapack_id, docId, idx, ch, JSON.stringify({ ...metadata, filename }), vecToBlob(embedLocal(ch)), at);
    });

    const reply = { datapack_id, document_id: docId, filename, already_uploaded: false, status: 'completed', chunks_processed: chunks.length };
    this._recordCall({
      tool: 'knowledgebase_upload_document',
      datapack_id,
      agent_id,
      kb_n: chunks.length,
      ms: performance.now() - t0,
      args: { datapack_id, filename, size: Buffer.byteLength(text, 'utf8'), content_hash: sha256 },
      reply
    });
    return reply;
  }

  kbSearch({ datapack_id, query, agent_id = 'meko_agent', conversation_id = '', limit = 5 }) {
    const t0 = performance.now();
    const res = this._searchKbCore({ datapack_id, query, limit });
    const reply = { results: res.items, count: res.items.length };
    this._recordCall({
      tool: 'knowledgebase_search',
      datapack_id,
      agent_id,
      conversation_id: conversation_id ? normalizeConversationId(conversation_id) : '',
      ms: performance.now() - t0,
      kb_n: res.items.length,
      steps: [{ step: 'knowledgebase_search', ms: res.ms, n: res.items.length, ids: res.items.map((k) => k.id) }],
      args: { datapack_id, query, limit },
      reply
    });
    return reply;
  }

  artifactPut({ datapack_id, filename, content_type = 'application/json', content_base64, agent_id = 'meko_agent', conversation_id = '' }) {
    const t0 = performance.now();
    const dp = this._requireDatapack(datapack_id);
    if (!dp) return { error: 'datapack_access_denied', detail: 'Datapack not found' };
    let buf;
    try {
      buf = Buffer.from(String(content_base64 || ''), 'base64');
    } catch {
      return { error: 'invalid_base64', detail: 'Invalid base64 payload' };
    }
    if (buf.length > MAX_ARTIFACT_BYTES) {
      return { error: 'artifact_too_large', detail: `Artifact exceeds ${MAX_ARTIFACT_BYTES} bytes` };
    }
    const hash = sha256Hex(buf);
    const existing = this.db.prepare(`SELECT * FROM artifacts WHERE datapack_id = ? AND content_hash = ?`).get(datapack_id, hash);
    if (existing) {
      return {
        artifact_id: existing.artifact_id,
        content_hash: existing.content_hash,
        filename: existing.filename,
        content_type: existing.content_type,
        size_bytes: existing.size_bytes,
        stored_in: existing.stored_in,
        created_at: existing.created_at,
        deduplicated: true
      };
    }
    const id = crypto.randomUUID();
    const at = nowIso();
    this.db.prepare(`
      INSERT INTO artifacts (artifact_id, datapack_id, content_hash, filename, content_type, size_bytes, content_base64, agent_id, stored_in, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'db', ?)
    `).run(id, datapack_id, hash, filename, content_type, buf.length, buf.toString('base64'), agent_id, at);
    const reply = { artifact_id: id, content_hash: hash, filename, content_type, size_bytes: buf.length, stored_in: 'db', created_at: at };
    this._recordCall({
      tool: 'artifact_put',
      datapack_id,
      agent_id,
      conversation_id: conversation_id ? normalizeConversationId(conversation_id) : '',
      ms: performance.now() - t0,
      args: { datapack_id, filename, content_type, size_bytes: buf.length },
      reply
    });
    return reply;
  }

  artifactGet({ datapack_id, artifact_id = '', content_hash = '' }) {
    const row = artifact_id
      ? this.db.prepare(`SELECT * FROM artifacts WHERE datapack_id = ? AND artifact_id = ?`).get(datapack_id, artifact_id)
      : this.db.prepare(`SELECT * FROM artifacts WHERE datapack_id = ? AND content_hash = ?`).get(datapack_id, content_hash);
    if (!row) return { error: 'ARTIFACT_NOT_FOUND', detail: 'Artifact not found' };
    this.db.prepare(`UPDATE artifacts SET last_read_at = ? WHERE artifact_id = ?`).run(nowIso(), row.artifact_id);
    return {
      artifact_id: row.artifact_id,
      content_hash: row.content_hash,
      filename: row.filename,
      content_type: row.content_type,
      size_bytes: row.size_bytes,
      stored_in: row.stored_in,
      created_at: row.created_at,
      content_base64: row.content_base64
    };
  }

  listArtifacts({ datapack_id, limit = 50 }) {
    return this.db.prepare(`
      SELECT artifact_id, content_hash, filename, content_type, size_bytes, agent_id, stored_in, created_at, last_read_at
      FROM artifacts WHERE datapack_id = ? ORDER BY created_at DESC LIMIT ?
    `).all(datapack_id, limit);
  }

  getQuestions({ datapack_id, state = 'all' }) {
    const all = this.db.prepare(`SELECT * FROM questions WHERE datapack_id = ? ORDER BY last_at DESC`).all(datapack_id);
    const counts = { open: 0, dismissed: 0, taught: 0 };
    const openBreakdown = { empty: 0, weak: 0 };
    for (const r of all) {
      counts[r.state] = (counts[r.state] || 0) + 1;
      if (r.state === 'open') openBreakdown[r.latest_quality] = (openBreakdown[r.latest_quality] || 0) + 1;
    }
    const filtered = state === 'all' ? all : all.filter((r) => r.state === state);
    return {
      location: 'local',
      questions: filtered.map((r) => ({
        key: r.key,
        query: r.query,
        quality: r.latest_quality,
        tool: r.latest_tool,
        results: r.latest_results,
        top_score: r.top_score,
        top_raw: r.top_raw,
        asks: r.asks,
        agents: JSON.parse(r.agents_json),
        conversations: JSON.parse(r.conversations_json),
        first_at: r.first_at,
        last_at: r.last_at,
        state: r.state,
        taught: r.taught_json ? JSON.parse(r.taught_json) : null,
        dismissal: r.dismissal_json ? JSON.parse(r.dismissal_json) : null
      })),
      counts,
      open: openBreakdown
    };
  }

  teachQuestion({ datapack_id, key, text, actor = 'human_reviewer' }) {
    const q = this.db.prepare(`SELECT * FROM questions WHERE datapack_id = ? AND key = ?`).get(datapack_id, key);
    if (!q) return { error: 'NOT_FOUND', detail: 'Context gap question not found' };
    const body = String(text || '').trim();
    if (!body || body.length > 2000) return { error: 'VALIDATION_ERROR', detail: 'Teach text must be 1-2000 chars' };
    const memRes = this.memoryAdd({
      datapack_id,
      text: body,
      agent_id: 'meko_web_ui',
      metadata: { source: 'meko', kind: 'taught', question: q.query.slice(0, 300), taught_by: actor }
    });
    const memId = memRes.results[0].id;
    const at = nowIso();
    const taught = { text: body, memory_id: memId, at, conversation_id: null };
    this.db.prepare(`
      UPDATE questions SET state = 'taught', person_taught_at = ?, taught_json = ?, answered_at = ?
      WHERE datapack_id = ? AND key = ?
    `).run(at, JSON.stringify(taught), at, datapack_id, key);
    this.db.prepare(`
      INSERT INTO hitl_decisions (decision_id, question_key, action, actor, rationale, meko_tool_called, meko_reply_json, created_at)
      VALUES (?, ?, 'teach_gap', ?, ?, 'memory_add', ?, ?)
    `).run(crypto.randomUUID(), key, actor, body, JSON.stringify(memRes), at);
    return { key, state: 'taught', taught };
  }

  markQuestion({ datapack_id, key, state, actor = 'human_reviewer', rationale = '' }) {
    const q = this.db.prepare(`SELECT * FROM questions WHERE datapack_id = ? AND key = ?`).get(datapack_id, key);
    if (!q) return { error: 'NOT_FOUND', detail: 'Context gap question not found' };
    const nextState = state === null ? 'open' : state;
    const at = nowIso();
    this.db.prepare(`
      UPDATE questions SET state = ?, person_dismissed_at = ?, dismissal_json = ?
      WHERE datapack_id = ? AND key = ?
    `).run(
      nextState,
      nextState === 'dismissed' ? at : null,
      nextState === 'dismissed' ? JSON.stringify({ actor, rationale, at }) : null,
      datapack_id, key
    );
    this.db.prepare(`
      INSERT INTO hitl_decisions (decision_id, question_key, action, actor, rationale, meko_tool_called, meko_reply_json, created_at)
      VALUES (?, ?, 'dismiss_gap', ?, ?, 'questions/mark', ?, ?)
    `).run(crypto.randomUUID(), key, actor, rationale || 'Marked via HITL console', JSON.stringify({ key, state: nextState }), at);
    return { key, state: nextState };
  }

  datapackMetrics({ datapack_id }) {
    const dp = this._requireDatapack(datapack_id);
    if (!dp) return { error: 'datapack_access_denied', detail: 'Datapack not found' };
    const cs = this.db.prepare(`SELECT * FROM call_log WHERE datapack_id = ? AND tool = 'context_search' AND tokens_if_raw > 0`).all(datapack_id);
    const tokensSent = cs.reduce((a, r) => a + r.tokens_sent, 0);
    const tokensSaved = cs.reduce((a, r) => a + r.tokens_saved, 0);
    const tokensBaseline = cs.reduce((a, r) => a + r.tokens_if_raw, 0);
    const high = cs.reduce((a, r) => a + r.score_high, 0);
    const mid = cs.reduce((a, r) => a + r.score_mid, 0);
    const low = cs.reduce((a, r) => a + r.score_low, 0);
    const totalScored = high + mid + low;
    const kbChunks = this._kbChunkCount(datapack_id);
    const memCount = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE datapack_id = ?`).get(datapack_id).c);
    const convCount = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM conversations WHERE datapack_id = ?`).get(datapack_id).c);
    const convBytes = Number(this.db.prepare(`SELECT COALESCE(SUM(LENGTH(input_text) + LENGTH(output_text)), 0) AS b FROM messages WHERE datapack_id = ?`).get(datapack_id).b);
    const convTokens = Math.round(convBytes / 4);
    return {
      datapack_id,
      datapack_name: dp.datapack_name,
      used_default: false,
      days: 90,
      searches: cs.length,
      context_size: {
        tokens: kbChunks * TOKENS_PER_KB_RESULT + memCount * TOKENS_PER_MEMORY_RESULT + convTokens,
        knowledge: kbChunks * TOKENS_PER_KB_RESULT,
        memories: memCount * TOKENS_PER_MEMORY_RESULT,
        conversations: { count: convCount, tokens: convTokens }
      },
      context_efficiency: {
        tokens_sent: tokensSent,
        tokens_saved: tokensSaved,
        tokens_if_raw: tokensBaseline,
        saved_pct: tokensBaseline > 0 ? Number(((tokensSaved / tokensBaseline) * 100).toFixed(1)) : null
      },
      context_relevance: {
        relevant_pct: totalScored > 0 ? Number((((high + mid) / totalScored) * 100).toFixed(1)) : null,
        high,
        mid,
        low
      }
    };
  }

  getUsage({ datapack_id }) {
    const rows = this.db.prepare(`SELECT * FROM call_log WHERE datapack_id = ? ORDER BY id DESC`).all(datapack_id);
    const byTool = new Map();
    const byAgent = new Map();
    let errors = 0;
    for (const r of rows) {
      if (!r.ok) errors++;
      if (!byTool.has(r.tool)) byTool.set(r.tool, { tool: r.tool, calls: 0, errors: 0, ms: [] });
      const t = byTool.get(r.tool);
      t.calls++; if (!r.ok) t.errors++; t.ms.push(r.ms);
      if (!byAgent.has(r.agent_id)) byAgent.set(r.agent_id, { agent_id: r.agent_id, calls: 0, searches: 0, last_at: r.at });
      const ag = byAgent.get(r.agent_id);
      ag.calls++; if (r.tool.includes('search')) ag.searches++;
    }
    return {
      calls: rows.length,
      errors,
      tools: [...byTool.values()].map((t) => ({ tool: t.tool, calls: t.calls, errors: t.errors, p50_ms: percentile(t.ms, 50), p95_ms: percentile(t.ms, 95) })),
      agents: [...byAgent.values()],
      recent: rows.slice(0, 35).map((r) => ({
        id: r.id,
        at: r.at,
        tool: r.tool,
        agent_id: r.agent_id,
        conversation_id: r.conversation_id,
        ok: Boolean(r.ok),
        error_code: r.error_code,
        ms: r.ms,
        memory_n: r.memory_n,
        kb_n: r.kb_n,
        conversation_n: r.conversation_n,
        tokens_sent: r.tokens_sent,
        tokens_saved: r.tokens_saved,
        tokens_if_raw: r.tokens_if_raw,
        steps: JSON.parse(r.steps_json || '[]')
      }))
    };
  }

  getCallById(id) {
    const row = this.db.prepare(`SELECT * FROM call_log WHERE id = ?`).get(Number(id));
    if (!row) return { error: 'NOT_FOUND', detail: 'Call not found' };
    const contents = this.db.prepare(`SELECT * FROM call_contents WHERE call_id = ?`).get(Number(id));
    return {
      ...row,
      ok: Boolean(row.ok),
      steps: JSON.parse(row.steps_json || '[]'),
      args: contents ? JSON.parse(contents.args_json) : null,
      reply: contents ? JSON.parse(contents.reply_json) : null,
      cut: contents ? Boolean(contents.cut) : false
    };
  }

  getMemoryMap({ datapack_id, q = '' }) {
    const memRows = this.db.prepare(`SELECT * FROM memories WHERE datapack_id = ? ORDER BY created_at DESC LIMIT 180`).all(datapack_id);
    const proRows = this.db.prepare(`SELECT * FROM promoted_memories WHERE datapack_id = ? ORDER BY promoted_at DESC LIMIT 120`).all(datapack_id);
    const items = [
      ...memRows.map((r) => ({
        id: r.id,
        text: r.text,
        state: r.promotion_action === 'keep_as_memory' ? 'kept' : 'learning',
        agent_id: r.agent_id,
        conversation_id: r.conversation_id,
        metadata: JSON.parse(r.metadata_json || '{}'),
        created_at: r.created_at,
        vec: blobToVec(r.embedding)
      })),
      ...proRows.map((r) => ({
        id: r.id,
        text: r.text,
        state: 'collective',
        agent_id: r.agent_id,
        conversation_id: r.conversation_id,
        metadata: JSON.parse(r.metadata_json || '{}'),
        created_at: r.promoted_at,
        vec: blobToVec(r.embedding)
      }))
    ];
    if (!items.length) return { points: [], links: [], query: null };

    const pca = projectPca2d(items.map((it) => it.vec));
    const qVec = q ? embedLocal(q) : null;
    let queryCoord = null;
    if (qVec) {
      let x = 0; let y = 0;
      for (let i = 0; i < EMBED_DIMS; i++) {
        const d = qVec[i] - pca.mean[i];
        x += d * pca.pc1[i];
        y += d * pca.pc2[i];
      }
      queryCoord = [Number(Math.max(-1, Math.min(1, x / pca.maxAbs)).toFixed(4)), Number(Math.max(-1, Math.min(1, y / pca.maxAbs)).toFixed(4))];
    }

    const points = items.map((it, idx) => ({
      id: it.id,
      text: it.text,
      state: it.state,
      agent_id: it.agent_id,
      conversation_id: it.conversation_id,
      metadata: it.metadata,
      created_at: it.created_at,
      x: pca.coords[idx][0],
      y: pca.coords[idx][1],
      similarity: qVec ? Number(cosineSim(qVec, it.vec).toFixed(4)) : null
    }));

    // Link each node to its top 2 neighbors at cosine >= 0.32
    const linkKeys = new Set();
    const links = [];
    for (let i = 0; i < items.length; i++) {
      const neighbors = [];
      for (let j = 0; j < items.length; j++) {
        if (i === j) continue;
        const s = cosineSim(items[i].vec, items[j].vec);
        if (s >= 0.32) neighbors.push({ j, s });
      }
      neighbors.sort((a, b) => b.s - a.s);
      for (const n of neighbors.slice(0, 2)) {
        const key = i < n.j ? `${i}:${n.j}` : `${n.j}:${i}`;
        if (!linkKeys.has(key)) {
          linkKeys.add(key);
          links.push({ a: i, b: n.j, similarity: Number(n.s.toFixed(4)) });
        }
      }
    }
    return { points, links, query: queryCoord };
  }
}
