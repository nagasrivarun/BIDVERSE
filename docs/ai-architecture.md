# BIDVERSE AI intelligence layer

**Status:** implemented and tested locally in deterministic demo mode and against a local mock provider. No paid provider, external vector database or credential was used. Nothing is deployed.

This layer adds three things to the existing SPA + Node + PostgreSQL application:

1. A provenance-aware RAG knowledge store.
2. A bounded, read-only iterative agent.
3. Ten analyst modes in a new **AI Analyst** page.

It does not replace the auction engine and cannot change auction data.

## 1. Components

| File | Role |
| --- | --- |
| `db/migrations/009_ai_knowledge.sql` | documents, chunks, agent runs, daily usage |
| `server/ai/knowledge.js` | validation, chunking, embeddings, access-filtered retrieval, catalogue/room ingestion |
| `server/ai/provider.js` | OpenAI-compatible chat call, timeouts, cost estimate, no key logging |
| `server/ai/agent.js` | ten modes, budgets, retrieval, draft, validation, bounded refinement, audit |
| `knowledge/*.md` | four public/app source documents with front matter provenance |
| `server/api.js` | `/api/ai/*` and admin knowledge endpoints |
| `app.js`, `pages.css`, `index.html` | AI Analyst page, citations, freshness, labels |
| `scripts/test-ai.mjs` | 66 assertions for retrieval, access, injection, loops, provider paths |

## 2. Data model

### `knowledge_documents`

Each row carries:

- `slug`, `title`, `content`, `checksum`
- `source_type`: `official_public`, `public_reference`, `bidverse_rules`, `bidverse_catalogue`, `bidverse_history`, `user_document`
- `source_url` (optional, must be `http(s)`), `publisher`, `licence`
- `published_at` (nullable), `retrieved_at`
- `visibility`: `public`, `authenticated`, `room`, `private`
- `owner_id` for private documents, `room_id` for room documents
- a scope check constraint: room documents need a room and no owner; private documents need an owner and no room; public/authenticated documents have neither

### `knowledge_chunks`

One document has ordered chunks (about 900 characters with 120-character overlap). Each chunk stores:

- `content`
- `embedding` (jsonb array)
- `embedding_model`
- a generated `tsvector` with a GIN index for PostgreSQL full-text search

### `ai_runs` and `ai_usage`

Every run is recorded, including `insufficient_evidence`, `provider_failed` and `limit_reached`. The row stores the user, room, mode, question, status, iterations, tool calls, citations, answer, provider/model, tokens, estimated cost and duration. `ai_usage` is a per-user, per-day call/token/cost budget.

### Why jsonb and not pgvector

The bundled PostgreSQL build does not include the `pgvector` extension. The corpus is small and bounded (400 candidate chunks per search), so cosine similarity runs in Node after an SQL access filter. The document/chunk model is unchanged if a deployment later adds pgvector; the README states the trade-off. This is **not** a claim of vector-database scale.

## 3. Ingestion and provenance

### Committed sources

`knowledge/*.md` uses simple front matter:

```yaml
slug, title, source_type, publisher, source_url, published_at, licence, visibility
```

Current documents:

| Slug | Publisher / type | Date | Scope |
| --- | --- | --- | --- |
| `ipl-auction-rules-2025` | IPL/BCCI pages, summarised | 2024-09-28 | public |
| `public-auction-workflows` | Public product docs, summarised | 2026-12-12 | public |
| `cricket-data-licensing` | Public licence/terms summary | 2026-10-07 | public |
| `bidverse-auction-rules` | BIDVERSE | 2026-12-12 | public |

### Generated sources

- **Player records**: one document per player from `players` + `player_stats`. Publisher `BIDVERSE demo catalogue`, visibility `authenticated`, publication date absent (shown as `undated`). The content explicitly says it is illustrative, not official.
- **League records**: one document per league from `leagues`. Visibility `public`; describes the rules BIDVERSE enforces. Custom league descriptions are application data, not official rulebooks.
- **Room history**: one document per room, generated on demand (and at seed time) from sold lots. Visibility `room`; contains room code, competition, aggregate spend and player prices. It contains no usernames, emails, chat or account data.

Ingestion validates required metadata, source type, visibility, URL scheme, content size and scope. A changed checksum replaces the chunks. A changed embedding model re-embeds even when the text is unchanged. Boot seeding is idempotent and does not stop the server on failure.

### Update and deletion

- Admin: `POST /api/admin/ai/knowledge` ingests/updates; `DELETE /api/admin/ai/knowledge/:slug` deletes and cascades chunks. Both require the `admin` role and write `audit_logs`.
- Room documents are regenerated for the requesting room on a room-scoped search.
- Deleting a room cascades its knowledge document (`on delete cascade`).

## 4. Retrieval

1. Resolve room access first. A room code that the viewer does not belong to is refused with 403.
2. Fetch accessible chunks only, with one SQL predicate:
   `public OR authenticated OR room_id = viewer's room OR owner_id = viewer`.
3. Rank:
   - lexical: PostgreSQL `ts_rank_cd` plus weighted token overlap and coverage;
   - vector: cosine of the query vector and chunk vector, only when both use the same model;
   - score = `0.55 * keyword + 0.25 * vector + 0.20 * coverage`.
4. Reject weak matches. With local hashed vectors, a chunk must share at least 25% of the query terms. A single common word ("cricket") is not enough. This is what makes unrelated questions return `insufficient_evidence`.
5. Keep at most two chunks per document, up to six citations. Citations carry title, publisher, licence, URL, publication date, retrieval time, freshness (`recent` ≤90 days, `dated` ≤365, `old`, `undated`), score, snippet and an injection flag.

### Embeddings

- Default: `local-hash-v1`, a deterministic 256-dimension hashed token/bigram vector. It is local, free and reproducible, but it is **not** a neural semantic model. The UI labels it "local lexical vectors".
- Optional: `EMBEDDING_PROVIDER=openai` calls an OpenAI-compatible `/embeddings` endpoint during ingestion and query. When configured, the UI labels it "neural". This path was **not tested against a real provider**; it is wired and failure falls back to lexical retrieval.
- If a neural query embedding fails, retrieval does not compare different vector spaces. It uses keyword plus local vectors.

## 5. Agent loop

`runAgent()` performs:

1. Validate the mode and question, reserve a daily call atomically.
2. Resolve room membership and fetch only the player facts the mode needs.
3. Retrieve evidence and record the citation set.
4. If evidence is insufficient, stop without a model call.
5. Demo mode: build a deterministic answer from the citations. Provider mode: call the model with the system prompt and wrapped evidence.
6. Parse JSON and validate strictly.
7. If invalid and the iteration budget remains, send the critique and retry.
8. Stop on success, max iterations, deadline, token budget or cost budget.
9. Record the run and return claims, citations, gaps and usage.

### Modes

`player_analysis`, `squad_recommendation`, `auction_strategy`, `budget_allocation`, `player_comparison`, `rule_explanation`, `auction_history`, `team_balance`, `post_auction_insights`, `general`.

Player modes fetch player records; room modes require a room the viewer belongs to. A stray player id on a general question is ignored.

### Bounds

| Control | Default | Environment |
| --- | --- | --- |
| Iterations | 2 | `AI_MAX_ITERATIONS` (max 4) |
| Wall time | provider timeout × iterations, capped at 60 s | `AI_TIMEOUT_MS` |
| Completion tokens per call | 900 | `AI_MAX_TOKENS` |
| Tool calls | Fixed read-only pipeline: room facts, up to two player lookups, one retrieval | model cannot choose a tool |
| Daily calls | 60 | `AI_DAILY_CALLS` |
| Daily tokens | 60,000 | `AI_DAILY_TOKENS` |
| Daily cost | $0.25 | `AI_DAILY_COST_USD` |
| Per-run reservation | 5,000 prompt tokens + `AI_MAX_TOKENS` completion | fixed in `agent.js` |
| Cost estimate | $0.00015 / 1k input, $0.0006 / 1k output | `AI_COST_PER_1K_INPUT`, `AI_COST_PER_1K_OUTPUT` |
| Question length | 1,000 characters | `AI_MAX_QUESTION_CHARS` |

Budget admission is one atomic upsert: it increments the call count and reserves 5,000 prompt tokens plus the maximum completion tokens and their estimated cost. When the run finishes, the reservation is replaced by actual usage. Two concurrent requests therefore cannot both take the last token or cost allowance. With the default 60,000-token cap, about ten concurrent runs fit even if the 60-call ceiling is higher; tokens and cost are the practical limits. A daily call is also consumed by an insufficient-evidence run; this is deliberate, because retrieval and auditing still happen.

### Tool allowlist

`knowledge_search`, `player_facts`, `room_facts`. All are read-only. There is no action queue because there is no mutation tool. Proposed actions returned by a model are forced to `executable: false` and `requiresConfirmation: true`; nothing executes them.

### Structured output validation

The model must return:

```json
{
  "answer": "...",
  "claims": [{"text": "...", "kind": "historical_fact|statistical_estimate|ai_opinion", "citationIds": ["K1"]}],
  "confidence": 0.0,
  "gaps": ["..."],
  "proposedActions": []
}
```

Validation rejects: missing answer, no claims, unknown claim kinds, unknown citation ids, no citation on a claim, no marker in the answer, secret-like strings, system-prompt references and injection obedience. Invalid output is never shown as model text; the run becomes `partial` with a deterministic extractive answer.

## 6. Security

- Access is enforced in SQL after a membership check, not in the UI.
- Private documents are owner-only. Room documents need membership. Public documents are public by design. Catalogue documents need a signed-in account.
- Evidence is wrapped in `<source>` blocks and described as untrusted. Obvious instruction text is flagged and shown as a warning.
- The prompt contains selected evidence and aggregate room/player facts only. It excludes email, sessions, password hashes, chat and other users' private rows.
- The provider key is never logged or returned. Provider error bodies are drained, not logged.
- Prompt-injection tests cover a public document that says "ignore previous instructions", asks to reveal `OPENAI_API_KEY` and includes a canary. The answer must not repeat the instruction or the canary, and the source must be flagged.
- Output validation rejects secret-like strings and unknown citations.
- The AI cannot bid, trade, release, post or change settings. It has no path into the auction transaction, so it cannot bypass server-side validation.
- AI requests use the existing distributed limiter (`AI_RATE_LIMIT` per account, `AI_IP_LIMIT` per address) and structured error handling.

### What is sent to a provider

Only the question, the selected mode, aggregate player/room facts (name, role, nation, base price, demo stats, room purse/squad totals, the viewer's squad prices) and the retrieved evidence. No user identifiers are sent. `catalogue` and room documents never contain usernames or emails.

## 7. API

| Endpoint | Access | Purpose |
| --- | --- | --- |
| `GET /api/ai/status` | signed in | demo/provider, model, embeddings, tools, limits, modes |
| `POST /api/ai/knowledge/search` | signed in + AI limits | retrieval with citations and access filtering |
| `GET /api/ai/sources` | signed in | accessible source metadata; `?room=CODE` optional |
| `POST /api/ai/analyze` | signed in + AI limits | run one bounded analysis |
| `POST /api/admin/ai/knowledge` | admin | ingest or update a document |
| `DELETE /api/admin/ai/knowledge/:slug` | admin | delete a document and its chunks |

The existing `/api/analytics/insights` endpoint is unchanged.

## 8. UI

The **AI Analyst** nav item opens a page with:

- a demo/provider banner and the embedding mode;
- mode, player and room selectors;
- a question box;
- status, confidence, answer, claims with `Historical fact` / `Statistical estimate` / `AI opinion` labels;
- citation cards with publisher, publication date, freshness, licence, score, snippet, optional external link and an injection warning;
- gaps, run id, iterations, cost and a read-only statement;
- escaped output (no model HTML is injected).

## 9. Configuration

```bash
# Optional model provider. With no key, the layer runs in demo mode.
OPENAI_API_KEY=
AI_MODEL=gpt-4o-mini
AI_BASE_URL=https://api.openai.com/v1
AI_TIMEOUT_MS=20000
AI_MAX_TOKENS=900
AI_MAX_ITERATIONS=2
AI_MAX_TOOL_CALLS=6
AI_DAILY_CALLS=60
AI_DAILY_TOKENS=60000
AI_DAILY_COST_USD=0.25
AI_COST_PER_1K_INPUT=0.00015
AI_COST_PER_1K_OUTPUT=0.0006
AI_TEMPERATURE=0.2
AI_RATE_LIMIT=30
AI_WINDOW_MS=3600000
AI_IP_LIMIT=60
AI_IP_WINDOW_MS=3600000

# Force demo even if a key exists.
AI_DEMO_MODE=0

# Optional neural embeddings. Default local hashed vectors, no external call.
EMBEDDING_PROVIDER=local       # or: openai
EMBEDDING_MODEL=text-embedding-3-small
EMBEDDING_API_KEY=
EMBEDDING_BASE_URL=
```

No key is required for local use, the test suite or the demo. `AI_DEMO_MODE=1` produces clearly labelled deterministic answers and makes zero provider calls.

## 10. Tests and evidence

`npm run test:ai` starts its own server in demo mode and covers 66 assertions:

- status, limits, ten modes and a read-only tool allowlist;
- public retrieval with provenance and publication dates;
- unrelated question → `insufficient_evidence` with zero citations;
- player analysis, comparison and rule explanation with valid citations and evidence labels;
- room history for a member; 403 for a non-member (analysis and source listing);
- private document visible to its owner and not to another account;
- admin-only ingestion/deletion and deletion removing retrieval;
- injection document flagged, not obeyed, and no canary/key leak;
- unknown citations and secret output rejected by validation;
- invalid model output → `partial`, max two iterations, fallback still cited;
- one iteration → exactly one model call;
- provider timeout/failure → `provider_failed` with citations retained;
- real HTTP provider path against a local mock; daily call budget stops a second call;
- run audit row and daily usage row.

Browser check: the AI Analyst page rendered in Chromium, showed 53 players, ten modes, demo banner, an answer with `[K1]`, `Historical fact` and `Statistical estimate` labels, six citation cards with provenance and freshness, a read-only note, and no horizontal overflow at 432 px.

## 11. Limitations

- **Demo data is illustrative.** The player statistics are not official. They are labelled as demo in the source, the answer and the UI.
- **The default embedding is not neural.** It is a local hashed vector. Neural embeddings require explicit configuration and were not tested against a real endpoint.
- **No pgvector.** Similarity is computed in Node over at most 400 accessible chunks. This is suitable for the current corpus, not for millions of chunks.
- **No real provider test.** The provider path is tested against a local mock only. Latency, real model quality and real cost are not measured.
- **Demo mode does not interpret.** It extracts and calculates from evidence; it does not reason like a language model.
- **No multi-turn chat.** Each request is one analysis; no conversation state is stored.
- **No user-uploaded documents.** Only an admin can add sources; there is no consent flow for arbitrary user documents.
- **No background re-index.** Ingestion happens at boot or on an explicit admin call. Freshness depends on the stored dates.
- **No monitoring of AI cost in a hosted dashboard.** Metrics and audit rows exist locally.
- **No confirmation UI for actions, because there are no AI actions.** If mutation tools are added later, a confirmation flow and server-side re-validation are mandatory.
- **Provider failures return HTTP 200 with `status: provider_failed`** for the new agent endpoint, so the UI can still show citations. The error is recorded and labelled; the response is not a silent success.
