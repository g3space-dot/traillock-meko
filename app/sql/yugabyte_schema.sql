-- TrailLock domain schema for YugabyteDB / PostgreSQL (Meko Cloud db_access target)
-- Pairs relational account-takeover state with Meko datapack context IDs so
-- every fraud block, promotion decision, and evidence bundle resolves in <2 min.
--
-- Local fidelity mode (MEKO_MODE=local) mirrors these exact tables inside node:sqlite.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Account baseline state (relational anchor referenced by all 4 agents)
CREATE TABLE IF NOT EXISTS fraud_accounts (
    account_id          TEXT PRIMARY KEY,
    segment             TEXT NOT NULL CHECK (segment IN ('consumer', 'merchant', 'vip', 'internal')),
    home_country        TEXT NOT NULL,
    home_asn            TEXT NOT NULL,
    primary_device_id   TEXT NOT NULL,
    mfa_method          TEXT NOT NULL,
    payout_cooldown_hrs INTEGER NOT NULL DEFAULT 24,
    risk_tier           TEXT NOT NULL DEFAULT 'normal' CHECK (risk_tier IN ('normal', 'watch', 'restricted', 'frozen')),
    open_incident_id    TEXT,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Raw cross-channel telemetry stream (login edge, device SDK, support desk)
CREATE TABLE IF NOT EXISTS fraud_events (
    event_id            TEXT PRIMARY KEY,
    seq_no              BIGINT NOT NULL,
    wave                INTEGER NOT NULL CHECK (wave IN (1, 2, 3)),
    channel             TEXT NOT NULL CHECK (channel IN ('login', 'device', 'support', 'payout')),
    account_id          TEXT NOT NULL REFERENCES fraud_accounts(account_id),
    actor_ip            TEXT NOT NULL,
    asn                 TEXT NOT NULL,
    country             TEXT NOT NULL,
    device_id           TEXT NOT NULL,
    fingerprint_hash    TEXT NOT NULL,
    payload_json        JSONB NOT NULL,
    summary_text        TEXT NOT NULL,
    campaign_tag        TEXT,               -- ground-truth label used ONLY by benchmark harness
    is_attack           BOOLEAN NOT NULL DEFAULT FALSE,
    occurred_at         TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fraud_events_account_time
    ON fraud_events (account_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_fraud_events_asn_fp
    ON fraud_events (asn, fingerprint_hash, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_fraud_events_wave
    ON fraud_events (wave, seq_no);

-- 3. Agent cross-channel verdict linked to Meko conversation & datapack call_log
CREATE TABLE IF NOT EXISTS fraud_verdicts (
    verdict_id          TEXT PRIMARY KEY,
    event_id            TEXT NOT NULL REFERENCES fraud_events(event_id),
    account_id          TEXT NOT NULL REFERENCES fraud_accounts(account_id),
    meko_datapack_id    TEXT NOT NULL,
    meko_conversation_id TEXT NOT NULL,
    mode                TEXT NOT NULL CHECK (mode IN ('baseline_silo', 'meko_shared')),
    decision            TEXT NOT NULL CHECK (decision IN ('allow', 'step_up', 'hold_payout', 'freeze_review')),
    risk_score          NUMERIC(5,4) NOT NULL,
    corroborating_agents TEXT[] NOT NULL DEFAULT '{}',
    matched_memory_ids  TEXT[] NOT NULL DEFAULT '{}',
    matched_kb_ids      TEXT[] NOT NULL DEFAULT '{}',
    artifact_id         TEXT,
    artifact_sha256     CHAR(64),
    tokens_sent         INTEGER NOT NULL,
    tokens_if_raw       INTEGER NOT NULL,
    rationale           TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fraud_verdicts_mode_event
    ON fraud_verdicts (mode, event_id);

-- 4. Private -> Shared memory promotion governance queue (HITL gate)
CREATE TABLE IF NOT EXISTS promotion_proposals (
    proposal_id         TEXT PRIMARY KEY,
    meko_datapack_id    TEXT NOT NULL,
    meko_memory_id      TEXT NOT NULL,
    source_agent_id     TEXT NOT NULL,
    conversation_id     TEXT NOT NULL,
    campaign_signature  TEXT NOT NULL,
    proposed_text       TEXT NOT NULL,
    corroboration_count INTEGER NOT NULL,
    supporting_agents   TEXT[] NOT NULL DEFAULT '{}',
    artifact_sha256     CHAR(64),
    poisoning_risk      NUMERIC(4,3) NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('pending', 'promoted', 'kept_private', 'dismissed')),
    reviewer            TEXT,
    review_note         TEXT,
    promoted_kb_chunk_id TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reviewed_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_promotion_proposals_status
    ON promotion_proposals (status, created_at DESC);

-- 5. Immutable Human-in-the-Loop audit trail (Theme 07: <2 min answer to "why?")
CREATE TABLE IF NOT EXISTS hitl_decisions (
    decision_id         TEXT PRIMARY KEY,
    proposal_id         TEXT REFERENCES promotion_proposals(proposal_id),
    question_key        TEXT,
    action              TEXT NOT NULL CHECK (action IN ('approve_promote', 'keep_private', 'dismiss', 'dismiss_gap', 'teach_gap', 'override_verdict')),
    actor               TEXT NOT NULL,
    rationale           TEXT NOT NULL,
    meko_tool_called    TEXT NOT NULL,
    meko_reply_json     JSONB NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Live cross-channel stream events mirror for decoupled cloud/local domain reads
CREATE TABLE IF NOT EXISTS stream_events (
    event_id            TEXT PRIMARY KEY,
    seq_no              BIGINT NOT NULL,
    wave                INTEGER NOT NULL,
    channel             TEXT NOT NULL,
    account_id          TEXT NOT NULL,
    actor_ip            TEXT NOT NULL,
    asn                 TEXT NOT NULL,
    country             TEXT NOT NULL,
    device_id           TEXT NOT NULL,
    fingerprint_hash    TEXT NOT NULL,
    payload_json        JSONB NOT NULL,
    summary_text        TEXT NOT NULL,
    campaign_tag        TEXT,
    is_attack           BOOLEAN NOT NULL DEFAULT FALSE,
    occurred_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
