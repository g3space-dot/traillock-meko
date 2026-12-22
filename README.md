# TrailLock

**Shared-memory Account Takeover (ATO) defense built on the Meko Context Engine contract.**

> *"One channel sees a weird login. Four agents sharing one datapack stop the payout."*

Submitted for **ContextCon: Remember Everything** (YugabyteDB / Meko · HackerEarth · **Theme 03: Agentic Fraud Detection — Remember the Attacker**, incorporating Theme 07 Auditability and Theme 08 Token Efficiency).

---

## Why This Exists

Siloed fraud agents break in two predictable ways:

1. **Missed campaigns.** A rotating-proxy credential spike at login, a headless WebDriver flag in device telemetry, and an urgent "unlock my payout email" ticket at support each look borderline alone. Separate histories mean no agent connects the trail before the payout clears.
2. **Poisoned memory & locked-out travelers.** Naive shared memory that auto-promotes every noisy alert turns a single VIP on hotel Wi-Fi into a permanent block rule.

TrailLock routes four specialized agents through **one governed Meko datapack** (`traillock-ato-defense`):
- Agents search collective memory, runbooks, and prior conversations via `context_search` before scoring.
- Suspicious observations land as **learnings** (`promotion_action = ''`), never blind global rules.
- When **2+ distinct agents** corroborate the same `ASN | fingerprint_root` signature, TrailLock bundles the evidence into a **SHA-256 deduplicated Meko artifact** (`artifact_put`) and queues a **Human-in-the-Loop promotion proposal** with a poisoning-risk score.
- Analysts either promote (`memory_promote` → `promoted_memories` + indexed KB chunk) or keep private (`keep_as_memory`, which Meko intentionally refuses to promote).
- Novel zero-day TTPs absent from runbooks surface automatically in Meko's **Context Gaps** queue (`empty` or `weak < 0.75`), where an analyst teaches a durable remediation fact (`memory_add`).
- Every call writes timings, score bands (`high >=0.75`, `mid 0.5–0.75`, `low <0.5`), token math, and separate `call_contents` payloads so anyone can audit *"why did the agents block this payout?"* in under two minutes.

---

## Honest Runtime Modes (Windows Compatibility Disclosure)

The official local `meko` binary supports macOS (Apple Silicon) and Linux only (`github.com/yugabyte/meko`). On Windows without WSL, TrailLock runs in **Local Fidelity Mode** by default and switches to real **Meko Cloud** purely through environment variables:

| Mode | Env | Storage / Transport | Labeling |
| --- | --- | --- | --- |
| **Local Fidelity (default)** | `MEKO_MODE=local` | Node 22.13+/26 built-in `node:sqlite` (`DatabaseSync`) with deterministic offline 384-dim feature-hashing vectors, BM25, Meko's exact fusion formula, `call_log`/`call_contents`, `questions`/`question_asks`, `promoted_memories`, and SHA-256 `artifacts`. Zero paid API keys, zero npm installs. | Explicitly labeled `LOCAL FIDELITY · NODE:SQLITE` in UI header, API `/healthz`, benchmark JSON, and docs. |
| **Meko Cloud (live)** | `MEKO_MODE=cloud` | Streamable HTTP JSON-RPC `POST /mcp` (`Authorization: Bearer <MEKO_API_KEY>`, `X-Meko-Client: traillock`) and REST `/api/v1` (`{data, error}` envelope) against `cloud.mekodata.ai` (YugabyteDB-backed). Refuses `filters` with `filters_not_supported` per Meko Cloud contract. | Switches UI badge to `MEKO CLOUD LIVE`. |

Every MCP tool name, REST path, error code, and scoring formula was verified directly against `src/meko/docs/api.md`, `src/meko/docs/context-engine.md`, and `src/meko/docs/cloud.md` in `yugabyte/meko`.

---

## Architecture

```mermaid
flowchart LR
  subgraph Stream["Cross-Channel Event Stream (1,500 events / 240 accounts)"]
    E1["login"]
    E2["device"]
    E3["support"]
    E4["payout"]
  end

  subgraph Agents["4 Specialized Agents"]
    A1["login-signal-agent"]
    A2["device-risk-agent"]
    A3["support-analyst-agent"]
    A4["governance-hitl-agent"]
  end

  subgraph Adapter["src/meko_client.mjs (Dual-Mode Adapter)"]
    MC["MEKO_MODE=local (node:sqlite)\nOR\nMEKO_MODE=cloud (/mcp + /api/v1)"]
  end

  subgraph Meko["Meko Governed Datapack: traillock-ato-defense"]
    KB["Knowledge Base\n(runbooks + promoted chunks)"]
    MEM["Memories (learnings)\nvs kept (keep_as_memory)"]
    PM["Promoted Memories\n(collective KB)"]
    CONV["Conversations\n(reasoning + plan)"]
    ART["Artifacts\n(SHA-256 JSON bundles)"]
    TRACE["call_log + call_contents\n& Context Gaps (<0.75)"]
  end

  HITL["Human Analyst\n(Control Room UI)"]

  E1 --> A1
  E2 --> A2
  E3 --> A3
  E4 --> A4
  A1 & A2 & A3 & A4 <--> MC
  MC <--> KB & MEM & PM & CONV & ART & TRACE
  HITL -->|"Approve -> memory_promote\nKeep -> keep_as_memory\nTeach -> memory_add"| MC
```

### Real Meko Integration Surface (`13 Meko MCP Tools + 2 Meko REST Endpoints (/metrics, /keep-as-memory)`)

- **13 Meko MCP Tools (`/mcp` Streamable HTTP JSON-RPC + SSE)**: `datapack_create` · `datapack_describe` · `context_search` · `memory_add` · `memory_search` · `memory_get_all` · `memory_promote` · `conversation_create` · `conversation_add_message` · `knowledgebase_upload_document` · `knowledgebase_search` · `artifact_put` · `artifact_get` *(plus `datapack_list`, `conversation_get`, `conversation_list` for Control Room listing/inspection)*
- **2 Meko REST Endpoints (`/api/v1`)**: `GET /datapacks/:id/metrics` (`/metrics`) · `POST /keep-as-memory` (`/keep-as-memory`) *(plus Control Room read/triage endpoints `/questions`, `/usage`, `/artifacts`, `/memory-map`, `/calls/:id`)*

Plus Meko's exact fusion score formula from `src/meko/context_engine/src/scoring.ts`:

```text
score = min((semantic + bm25_norm + entity_boost) / (1 + [bm25_norm > 0] + 0.5 * [entity_boost > 0]), 1)
```

And Meko's exact `token_savings` accounting (`1,000` tokens per KB chunk, `200` per memory, `1,000` if conversation hits match, against total KB chunks × `1,000` baseline or `10,000` if empty).

### Relational YugabyteDB / PostgreSQL Layer (`src/domain_store.mjs`)

TrailLock decouples its domain store (`promotion_proposals`, `hitl_decisions`, `fraud_verdicts`, `stream_events`, `fraud_accounts`, `fraud_events`) from Meko's local SQLite engine so **both `MEKO_MODE=local` and `MEKO_MODE=cloud` work end-to-end without `meko.db` coupling**:

- **Zero-dependency default (`TRAILLOCK_DOMAIN_DB`)**: Uses Node's built-in `node:sqlite` (`./data/traillock_domain.db` in cloud mode; co-located in `traillock_meko.db` in local mode unless overridden).
- **Optional YugabyteDB / PostgreSQL mode (`DATABASE_URL`)**: Set `DATABASE_URL` (or `YUGABYTE_DATABASE_URL`) and install the optional driver (`cd app && npm install pg`). `src/domain_store.mjs` dynamically imports `pg` and applies [`app/sql/yugabyte_schema.sql`](app/sql/yugabyte_schema.sql) automatically.

---

## Reproducible Benchmark Results

Generated deterministically via `node scripts/run_benchmark.mjs` (`seed = 20261223`, `1,500` events, `240` accounts, `6` multi-wave coordinated campaigns = `288` attack events, `210` realistic benign lookalikes, `1,002` routine events, `24` initial KB runbook chunks). Full raw output lives in [`app/benchmarks/results.json`](app/benchmarks/results.json).

| Metric | Baseline (Siloed, No Shared Memory) | TrailLock (Meko Shared Memory) | Delta |
| --- | ---: | ---: | ---: |
| **Total Stream Tokens Sent** | `46,539,600` (`31,026 / ev`) | **`2,042,260`** (`1,362 / ev`) | **`-95.6%`** |
| **Meko `context_search` Saved %** | N/A (full KB stuffed) | **`90.2%`** (`1.85M` vs `18.89M` raw) | **`+90.2%`** |
| **Context Relevance (`>= 0.50`)** | N/A | **`74.4%`** (`600` high · `1,476` mid · `713` low) | — |
| **Attack Recall (Blocked)** | `54.2%` (`156 / 288`) | **`99.7%`** (`287 / 288`) | **`+45.5 pp`** |
| **Wave 1 / Wave 2 / Wave 3 Recall** | `54.2% / 54.2% / 54.2%` | **`99.0% / 100.0% / 100.0%`** | **`+45.8 pp` (W2/W3)** |
| **Precision / F1** | `74.6% / 62.8%` | **`100.0% / 99.8%`** | **`+25.4 / +37.0 pp`** |
| **False-Positive Lockouts** | `53` benign lookalikes blocked | **`0`** | **`-100%`** |
| **Penalized Steps-to-Block** *(missed = 5)* | `3.67` | **`2.51`** | **`-1.16` steps** |
| **SHA-256 Forensic Artifacts** | `0` | **`12`** | **`+12`** |
| **Promoted Collective Signatures** | `0` | **`9`** (`3` kept pending HITL) | **`+9`** |
| **Context Gaps Flagged (`empty` / `weak`)** | `0` | **`72`** unique (`70` empty, `2` weak `<0.75`) | surfaced |
| **Benchmark Runtime** | — | **`2,156 ms`** (zero paid calls) | — |

### Honest Limitations (Read Before Comparing to Production)

1. **Synthetic lookalikes are cleaner than live traffic.** `F1 = 99.8%` and `FP = 0` come from deterministic benign lookalike markers matching Runbook 06 (`hotel_wifi + mfa_passed`, `managed_laptop + browser_auto_update`, `travel_note`, `shared_household_ip`). Real attackers spoof benign headers and rotate devices aggressively; treat these numbers as the **architectural delta** between siloed channel scoring and governed shared memory, not a live bank SLA.
2. **Local embeddings are lexical-semantic hashes, not MiniLM.** `MEKO_MODE=local` uses a deterministic 384-dim feature-hashing embedder so tests run offline on Windows in ~2 seconds. Switching to `MEKO_MODE=cloud` replaces it with Meko's real embeddings, cross-encoder reranking, and YugabyteDB distributed SQL + vector search.
3. **Routine empty searches inflate raw Context Gaps count.** Sampling `1 / 12` routine trusted sessions produces `empty` hits against attack-focused runbooks (`70` empty vs `2` weak `<0.75`). In production, scope gap logging to escalated or `score >= 0.30` queries so analysts triage novel TTPs rather than normal logins.

---

## Quick Start (Zero External Dependencies)

Requires **Node.js >= 22.13.0** (verified on Node `v26.13.1`). No `npm install` needed.

```bash
cd app

# 1. Run deterministic unit & integration tests (9/9 passing)
node --test tests/traillock.test.mjs

# 2. Reproduce the 1,500-event A/B benchmark -> benchmarks/results.json
node scripts/run_benchmark.mjs

# 3. Seed the local SQLite Meko store -> data/traillock_meko.db
node scripts/seed_demo.mjs

# 4. Launch the TrailLock Control Room UI on http://127.0.0.1:4317
node src/server.mjs
```

### Switching to Real Meko Cloud

1. Create a free account at `https://cloud.mekodata.ai/signup`.
2. Create an API key and a datapack (`traillock-ato-defense`).
3. Set environment variables and restart:

```bash
export MEKO_MODE=cloud
export MEKO_MCP_URL=https://cloud.mekodata.ai/mcp
export MEKO_API_BASE_URL=https://cloud.mekodata.ai/api/v1
export MEKO_API_KEY="<your-meko-cloud-api-key>"
export MEKO_DATAPACK_ID="<your-datapack-uuid>"
# Optional: persist domain tables in YugabyteDB / PostgreSQL (requires `npm install pg` inside app/)
# export DATABASE_URL="postgres://yugabyte:...@<host>:5433/traillock"
# Otherwise TrailLock automatically uses node:sqlite at TRAILLOCK_DOMAIN_DB (default ./data/traillock_domain.db)
node src/server.mjs
```

---

## Repository Layout

```text
├── LICENSE                        # MIT License
├── README.md                      # This document
├── SUBMISSION_PACK.md             # HackerEarth copy, <5m video script, CEO checklist
├── screenshots/                   # Chrome CDP visual QA captures of all 6 tabs
└── app/
    ├── package.json               # Zero runtime npm dependencies (Node built-ins only)
    ├── .env.example               # MEKO_MODE=local|cloud switch template
    ├── sql/yugabyte_schema.sql    # YugabyteDB / PostgreSQL domain DDL
    ├── src/
    │   ├── config.mjs             # Env config & honest mode banner
    │   ├── meko_local_engine.mjs  # Faithful node:sqlite Meko contract implementation
    │   ├── meko_client.mjs        # Dual-mode MCP JSON-RPC/SSE + REST /api/v1 adapter
    │   ├── domain_store.mjs       # Decoupled domain ledger (node:sqlite or optional pg/YugabyteDB)
    │   ├── dataset_generator.mjs  # Seeded 1,500-event multi-wave ATO generator + runbooks
    │   ├── agents.mjs             # 4 specialized agents + poisoning-risk scorer
    │   ├── orchestrator.mjs       # Siloed baseline vs Meko shared pipeline + HITL gate + simulator
    │   └── server.mjs             # HTTP control room & API server (loopback default)
    ├── public/
    │   ├── index.html             # 6-tab Control Room UI (Light Editorial + Obsidian Dark)
    │   ├── styles.css             # Monochrome editorial CSS tokens
    │   └── app.js                 # Interactive SVG PCA map, HITL mutations, trace inspector
    ├── scripts/
    │   ├── run_benchmark.mjs      # Writes benchmarks/results.json
    │   └── seed_demo.mjs          # Atomic VACUUM INTO demo DB builder
    ├── benchmarks/results.json    # Reproducible benchmark output
    └── tests/traillock.test.mjs   # 9 automated unit/integration tests (local + cloud SSE/HITL)
```

## License

MIT — see [`LICENSE`](LICENSE).
