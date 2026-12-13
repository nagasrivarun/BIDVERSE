-- BIDVERSE migration 009: retrieval-augmented knowledge and agent audit.
--
-- Embeddings are stored as JSON arrays in jsonb. pgvector is not available in
-- the embedded PostgreSQL build, and the corpus is small, so cosine similarity
-- is computed in the application after an access-filtered fetch. Swapping this
-- column for pgvector later does not change the document/chunk model.
--
-- Every document carries provenance and a visibility scope. Room history is
-- scoped to one room and is only retrievable by that room's members; private
-- documents are owner-only. The retrieval query enforces both, not the UI.

create table if not exists knowledge_documents(
  id bigserial primary key,
  slug text not null unique,
  title text not null,
  source_type text not null check (source_type in (
    'official_public','public_reference','bidverse_rules','bidverse_catalogue','bidverse_history','user_document'
  )),
  source_url text,
  publisher text not null,
  licence text not null,
  published_at date,
  retrieved_at timestamptz not null default now(),
  visibility text not null default 'public' check (visibility in ('public','authenticated','room','private')),
  owner_id bigint references users(id) on delete cascade,
  room_id bigint references rooms(id) on delete cascade,
  content text not null,
  checksum text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint knowledge_scope_check check (
    (visibility = 'room' and room_id is not null and owner_id is null) or
    (visibility = 'private' and owner_id is not null and room_id is null) or
    (visibility in ('public','authenticated') and owner_id is null and room_id is null)
  )
);
create index if not exists knowledge_documents_scope_idx on knowledge_documents (visibility, room_id, owner_id);

create table if not exists knowledge_chunks(
  id bigserial primary key,
  document_id bigint not null references knowledge_documents(id) on delete cascade,
  ordinal int not null check (ordinal >= 0),
  content text not null,
  embedding jsonb,
  embedding_model text,
  search tsvector generated always as (to_tsvector('english', content)) stored,
  created_at timestamptz not null default now(),
  unique (document_id, ordinal)
);
create index if not exists knowledge_chunks_document_idx on knowledge_chunks (document_id, ordinal);
create index if not exists knowledge_chunks_search_idx on knowledge_chunks using gin (search);

-- One row per agent execution, including failed and insufficient-evidence runs.
create table if not exists ai_runs(
  id text primary key,
  user_id bigint not null references users(id) on delete cascade,
  room_id bigint references rooms(id) on delete set null,
  mode text not null,
  question text not null,
  status text not null check (status in ('ok','partial','insufficient_evidence','provider_failed','limit_reached','error')),
  iterations int not null default 0,
  tool_calls int not null default 0,
  citations jsonb not null default '[]'::jsonb,
  answer text,
  provider text,
  model text,
  prompt_tokens int not null default 0,
  completion_tokens int not null default 0,
  cost_usd numeric(12,6) not null default 0,
  duration_ms int not null default 0,
  error text,
  created_at timestamptz not null default now()
);
create index if not exists ai_runs_user_idx on ai_runs (user_id, created_at desc);
create index if not exists ai_runs_room_idx on ai_runs (room_id, created_at desc);

-- Daily per-account budget. The upsert reserves a call atomically, so two
-- concurrent requests cannot both take the last allowance.
create table if not exists ai_usage(
  user_id bigint not null references users(id) on delete cascade,
  day date not null default current_date,
  calls int not null default 0 check (calls >= 0),
  tokens int not null default 0 check (tokens >= 0),
  cost_usd numeric(12,6) not null default 0,
  primary key (user_id, day)
);

-- Citations are validated against these rows before an answer is returned.
-- No mutation tool is allowed, so there is no AI action queue to confirm.
