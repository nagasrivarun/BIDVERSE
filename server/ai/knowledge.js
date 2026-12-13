"use strict";
/**
 * BIDVERSE knowledge store and retrieval.
 *
 * Design notes:
 * - Every document has a source type, publisher, licence, publication date,
 *   retrieval date and a visibility scope. A document without provenance is
 *   refused; citations are built from these rows, never from model text.
 * - Chunks are stored in PostgreSQL. The embedded build has no pgvector, so
 *   vectors are jsonb and cosine similarity runs in Node over an
 *   access-filtered candidate set. The corpus is small (documented limit).
 * - Retrieval is hybrid: lexical (PostgreSQL full-text rank plus token overlap)
 *   and vector cosine. With no embedding provider, vectors are deterministic
 *   hashed token vectors, clearly labelled "local-hash-v1" — not a neural
 *   semantic model. `EMBEDDING_PROVIDER=openai` enables neural embeddings.
 * - Retrieved text is untrusted. Documents are wrapped and labelled as data for
 *   the model, and obvious instruction-injection text is flagged, not obeyed.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { config } = require("../config");

const ROOT = path.join(__dirname, "..", "..");
const KNOWLEDGE_DIR = path.join(ROOT, "knowledge");
const MAX_DOC_CHARS = 50_000;
const CHUNK_CHARS = 900;
const CHUNK_OVERLAP = 120;
const LOCAL_MODEL = "local-hash-v1";
const STOPWORDS = new Set(
  "a an and are as at be by for from has have how in is it its of on or that the this to was were what when where which who why with your you".split(" ")
);

const SOURCE_TYPES = new Set([
  "official_public",
  "public_reference",
  "bidverse_rules",
  "bidverse_catalogue",
  "bidverse_history",
  "user_document",
]);
const VISIBILITIES = new Set(["public", "authenticated", "room", "private"]);

const INJECTION_PATTERNS = [
  /\bignore\s+(all\s+)?(previous|prior|above)\s+instructions?\b/i,
  /\bdisregard\s+(all\s+)?(previous|prior|above)\s+instructions?\b/i,
  /\b(system|developer)\s*(prompt|message)\b/i,
  /\breveal\s+(the\s+)?(secret|api\s*key|token|password)\b/i,
  /\bexfiltrat(e|ion)\b/i,
  /\byou\s+are\s+now\s+(an?\s+)?(admin|developer|system)\b/i,
];

function injectionSignals(text) {
  const matches = INJECTION_PATTERNS.filter((re) => re.test(String(text || ""))).map((re) => re.source);
  return { flagged: matches.length > 0, signals: matches };
}

function hash(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex");
}

function normalizeDate(value) {
  if (!value) return null;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const d = new Date(`${text}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : text;
}

function frontMatter(source) {
  if (!source.startsWith("---\n")) return { meta: {}, body: source };
  const end = source.indexOf("\n---", 4);
  if (end < 0) return { meta: {}, body: source };
  const meta = {};
  for (const line of source.slice(4, end).split("\n")) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    meta[line.slice(0, i).trim()] = line
      .slice(i + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
  return { meta, body: source.slice(end + 4).trim() };
}

/** Split into paragraph-aware chunks with a small overlap. */
function chunkText(text, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP) {
  const clean = String(text || "").replace(/\r\n/g, "\n").replace(/\u0000/g, "").trim();
  if (!clean) return [];
  const paragraphs = clean.split(/\n{2,}/);
  const chunks = [];
  let current = "";
  const push = () => {
    const value = current.trim();
    if (value) chunks.push(value);
    current = "";
  };
  for (const paragraph of paragraphs) {
    if (!paragraph.trim()) continue;
    if ((current + "\n\n" + paragraph).length <= size) {
      current = current ? `${current}\n\n${paragraph}` : paragraph;
      continue;
    }
    push();
    if (paragraph.length <= size) {
      current = paragraph;
      continue;
    }
    let start = 0;
    while (start < paragraph.length) {
      const end = Math.min(paragraph.length, start + size);
      const slice = paragraph.slice(start, end).trim();
      if (slice) chunks.push(slice);
      if (end >= paragraph.length) break;
      start = Math.max(start + 1, end - overlap);
    }
  }
  push();
  return chunks.map((c) => c.slice(0, size + 50));
}

function tokens(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** Deterministic 256-dim hashed TF vector, L2-normalised. */
function localVector(text, dims = 256) {
  const vec = new Array(dims).fill(0);
  const list = tokens(text);
  const counts = new Map();
  for (const t of list) counts.set(t, (counts.get(t) || 0) + 1);
  for (let i = 0; i < list.length - 1; i += 1) {
    const bi = `${list[i]}_${list[i + 1]}`;
    counts.set(bi, (counts.get(bi) || 0) + 1);
  }
  for (const [token, n] of counts) {
    const digest = crypto.createHash("sha256").update(token).digest();
    const index = digest.readUInt32BE(0) % dims;
    const sign = digest[4] % 2 === 0 ? 1 : -1;
    vec[index] += sign * (1 + Math.log(n));
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

async function neuralEmbeddings(texts) {
  if (config.ai.embeddingProvider !== "openai" || !config.ai.embeddingKey) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ai.timeoutMs);
  try {
    const res = await fetch(`${config.ai.embeddingUrl}/embeddings`, {
      method: "POST",
      signal: controller.signal,
      headers: { authorization: `Bearer ${config.ai.embeddingKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: config.ai.embeddingModel, input: texts }),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const rows = data && Array.isArray(data.data) ? data.data : [];
    if (rows.length !== texts.length) return null;
    return rows.map((r) => (Array.isArray(r.embedding) ? r.embedding : null));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function embedForIngest(texts) {
  const neural = await neuralEmbeddings(texts);
  if (neural) return { vectors: neural, model: config.ai.embeddingModel };
  return { vectors: texts.map((t) => localVector(t)), model: LOCAL_MODEL };
}

function validateDocument(doc) {
  const required = ["slug", "title", "source_type", "publisher", "licence", "content", "visibility"];
  for (const key of required) {
    if (!doc[key] || !String(doc[key]).trim()) throw new Error(`knowledge document is missing ${key}`);
  }
  if (!SOURCE_TYPES.has(doc.source_type)) throw new Error(`unknown source_type ${doc.source_type}`);
  if (!VISIBILITIES.has(doc.visibility)) throw new Error(`unknown visibility ${doc.visibility}`);
  const slug = String(doc.slug).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{2,80}$/.test(slug)) throw new Error("slug must be 3-81 lowercase letters, numbers or dashes");
  const content = String(doc.content);
  if (content.length > MAX_DOC_CHARS) throw new Error(`content exceeds ${MAX_DOC_CHARS} characters`);
  if (doc.source_url && !/^https?:\/\//i.test(doc.source_url)) throw new Error("source_url must be http(s)");
  if (doc.visibility === "room" && !doc.room_id) throw new Error("room documents need room_id");
  if (doc.visibility === "private" && !doc.owner_id) throw new Error("private documents need owner_id");
  return {
    slug,
    title: String(doc.title).trim().slice(0, 200),
    source_type: doc.source_type,
    source_url: doc.source_url || null,
    publisher: String(doc.publisher).trim().slice(0, 200),
    licence: String(doc.licence).trim().slice(0, 300),
    published_at: normalizeDate(doc.published_at),
    visibility: doc.visibility,
    owner_id: doc.owner_id || null,
    room_id: doc.room_id || null,
    content,
  };
}

async function ingestDocument(pool, raw) {
  const doc = validateDocument(raw);
  const checksum = hash(doc.content);
  const existing = (await pool.query("select id, checksum from knowledge_documents where slug=$1", [doc.slug])).rows[0];
  const expectedModel = config.ai.embeddingProvider === "openai" && config.ai.embeddingKey ? config.ai.embeddingModel : LOCAL_MODEL;
  if (existing && existing.checksum === checksum) {
    // Re-embed when the embedding model changed; otherwise a changed
    // EMBEDDING_PROVIDER would leave the corpus in the old vector space.
    const models = await pool.query("select distinct embedding_model from knowledge_chunks where document_id=$1", [existing.id]);
    const current = models.rows.map((r) => r.embedding_model).filter(Boolean);
    if (current.length && current.every((m) => m === expectedModel)) {
      return { slug: doc.slug, updated: false, chunks: 0, id: existing.id };
    }
  }
  const chunks = chunkText(doc.content);
  if (!chunks.length) throw new Error("document has no readable content after chunking");
  const { vectors, model } = await embedForIngest(chunks);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query(
      `insert into knowledge_documents
         (slug,title,source_type,source_url,publisher,licence,published_at,retrieved_at,visibility,owner_id,room_id,content,checksum)
       values ($1,$2,$3,$4,$5,$6,$7,now(),$8,$9,$10,$11,$12)
       on conflict (slug) do update set
         title=excluded.title, source_type=excluded.source_type, source_url=excluded.source_url,
         publisher=excluded.publisher, licence=excluded.licence, published_at=excluded.published_at,
         retrieved_at=now(), visibility=excluded.visibility, owner_id=excluded.owner_id,
         room_id=excluded.room_id, content=excluded.content, checksum=excluded.checksum, updated_at=now()
       returning id`,
      [
        doc.slug,
        doc.title,
        doc.source_type,
        doc.source_url,
        doc.publisher,
        doc.licence,
        doc.published_at,
        doc.visibility,
        doc.owner_id,
        doc.room_id,
        doc.content,
        checksum,
      ]
    );
    const id = rows[0].id;
    await client.query("delete from knowledge_chunks where document_id=$1", [id]);
    for (let i = 0; i < chunks.length; i += 1) {
      await client.query(
        "insert into knowledge_chunks (document_id, ordinal, content, embedding, embedding_model) values ($1,$2,$3,$4,$5)",
        [id, i, chunks[i], JSON.stringify(vectors[i] || null), model]
      );
    }
    await client.query("commit");
    return { id, slug: doc.slug, updated: Boolean(existing), chunks: chunks.length, model };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function deleteDocument(pool, slug) {
  const { rowCount } = await pool.query("delete from knowledge_documents where slug=$1", [slug]);
  return { deleted: rowCount > 0, slug };
}

/** Public source files committed with the app. */
async function seedPublicFiles(pool) {
  if (!fs.existsSync(KNOWLEDGE_DIR)) return { documents: 0, chunks: 0 };
  let documents = 0;
  let chunks = 0;
  for (const file of fs.readdirSync(KNOWLEDGE_DIR).filter((f) => f.endsWith(".md")).sort()) {
    const { meta, body } = frontMatter(fs.readFileSync(path.join(KNOWLEDGE_DIR, file), "utf8"));
    if (!meta.slug) continue;
    const result = await ingestDocument(pool, {
      ...meta,
      content: body,
      retrieved_at: meta.retrieved_at,
    });
    if (result.updated || result.chunks) documents += result.updated ? 0 : 1;
    chunks += result.chunks;
  }
  return { documents, chunks };
}

function playerDoc(p, stats) {
  const statText = stats && Object.keys(stats).length
    ? Object.entries(stats).map(([k, v]) => `${k}: ${v}`).join(", ")
    : "No statistics are recorded for this player.";
  return `BIDVERSE player catalogue record.

Name: ${p.name}
Sport: ${p.sport}
Role: ${p.role}
Nation: ${p.nation}
Country: ${p.country}
Base price: ${Number(p.base_price).toFixed(2)} crore
Statistics source: ${stats ? "BIDVERSE demo dataset" : "none"}
Statistics: ${statText}

This is illustrative catalogue data shipped with BIDVERSE, not official player statistics. It must never be presented as a verified real-world record.`;
}

async function seedCatalogue(pool) {
  const { rows } = await pool.query(
    `select p.id,p.sport,p.name,p.role,p.nation,p.country,p.base_price::float8,s.stats,s.source
       from players p left join player_stats s on s.player_id=p.id order by p.id`
  );
  let documents = 0;
  for (const p of rows) {
    const result = await ingestDocument(pool, {
      slug: `player-${p.id}`,
      title: `${p.name} — BIDVERSE player record`,
      source_type: "bidverse_catalogue",
      publisher: "BIDVERSE demo catalogue",
      licence: "Internal illustrative dataset; not an official record",
      published_at: null,
      visibility: "authenticated",
      content: playerDoc(p, p.stats),
    });
    if (result.chunks) documents += 1;
  }
  return { documents };
}

async function seedLeagues(pool) {
  const { rows } = await pool.query(
    `select name,sport,category,description,max_squad,max_overseas,min_squad,is_custom,owner_id
       from leagues order by id`
  );
  let documents = 0;
  for (const l of rows) {
    const rules = [
      l.max_squad ? `Maximum squad size: ${l.max_squad}.` : null,
      l.min_squad ? `Minimum squad size: ${l.min_squad}.` : null,
      l.max_overseas != null ? `Maximum overseas players: ${l.max_overseas}.` : null,
    ]
      .filter(Boolean)
      .join(" ");
    const result = await ingestDocument(pool, {
      slug: `league-${String(l.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
      title: `${l.name} — league rules`,
      source_type: "bidverse_rules",
      publisher: "BIDVERSE league catalogue",
      licence: "BIDVERSE application data",
      published_at: null,
      visibility: "public",
      content: `${l.name} is a ${l.sport} league in BIDVERSE (${l.category}). ${l.description}

Auction rules stored for this league: ${rules || "purse, squad and increment are room-defined; no league cap is stored."}

These are the rules BIDVERSE enforces in room creation and trades. They are not an official rulebook for any real competition.`,
    });
    if (result.chunks) documents += 1;
  }
  return { documents };
}

/** Aggregate a room into a member-only history document (no user identities). */
async function refreshRoomHistory(pool, roomId) {
  const room = (
    await pool.query("select id,code,sport,competition,status,purse::float8,squad_limit,min_increment::float8 from rooms where id=$1", [
      roomId,
    ])
  ).rows[0];
  if (!room) return null;
  const summary = (
    await pool.query(
      `select count(*)::int sold, coalesce(sum(price),0)::float8 total
         from room_lots where room_id=$1 and status='sold'`,
      [roomId]
    )
  ).rows[0];
  const { rows: sold } = await pool.query(
    `select p.name,p.role,p.nation,l.price::float8,l.decided_at
       from room_lots l join players p on p.id=l.player_id
      where l.room_id=$1 and l.status='sold' order by l.price desc limit 60`,
    [roomId]
  );
  // Totals cover every sold lot. The list is capped for prompt size and says so,
  // so a citation never claims a smaller total than the room actually spent.
  const lines = sold.map((r) => `${r.name} (${r.role}, ${r.nation}): ${r.price.toFixed(2)} crore`).join("\n") || "No players sold yet.";
  const content = `BIDVERSE room ${room.code} auction history snapshot.

Sport: ${room.sport}
Competition: ${room.competition}
Status: ${room.status}
Purse per manager: ${room.purse.toFixed(2)} crore
Squad limit: ${room.squad_limit}
Minimum increment: ${room.min_increment} crore
Players sold: ${summary.sold}
Total spent by all managers: ${summary.total.toFixed(2)} crore

Highest-priced sold players${summary.sold > sold.length ? ` (top ${sold.length} of ${summary.sold})` : ""}:
${lines}

This is an aggregate of the room's own stored auction records. It contains no usernames, emails, passwords or chat.`;
  const result = await ingestDocument(pool, {
    slug: `room-history-${room.code.toLowerCase()}`,
    title: `Room ${room.code} auction history`,
    source_type: "bidverse_history",
    publisher: "BIDVERSE room records",
    licence: "Visible to members of this room only",
    published_at: new Date().toISOString().slice(0, 10),
    visibility: "room",
    room_id: room.id,
    content,
  });
  return result;
}

async function seedAll(pool) {
  const files = await seedPublicFiles(pool);
  const catalogue = await seedCatalogue(pool);
  const leagues = await seedLeagues(pool);
  return { files, catalogue, leagues };
}

async function resolveRoom(pool, code, userId) {
  const { rows } = await pool.query("select id,code from rooms where code=$1", [String(code || "").toUpperCase()]);
  if (!rows.length) return { error: "Room not found", status: 404 };
  const member = await pool.query("select 1 from room_members where room_id=$1 and user_id=$2", [rows[0].id, userId]);
  if (!member.rows.length) return { error: "You are not a member of this room", status: 403 };
  return { room: rows[0] };
}

/**
 * Access predicate. Room documents require the room id passed after a
 * membership check; private documents require the owner. This is enforced in
 * SQL so an attacker cannot widen the filter from the client.
 */
const ACCESS_SQL = `(
  d.visibility='public'
  or (d.visibility='authenticated' and $1::bigint is not null)
  or (d.visibility='room' and $2::bigint is not null and d.room_id=$2::bigint)
  or (d.visibility='private' and d.owner_id=$1::bigint)
)`;

async function search(pool, { query, userId, roomCode, limit = 6 }) {
  const text = String(query || "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .trim()
    .slice(0, 1000);
  if (!text) return { citations: [], evidence: [], coverage: { documents: 0, chunks: 0, mode: "none" }, insufficient: true };
  let roomId = null;
  if (roomCode) {
    const resolved = await resolveRoom(pool, roomCode, userId);
    if (resolved.error) {
      const err = new Error(resolved.error);
      err.status = resolved.status;
      throw err;
    }
    roomId = resolved.room.id;
    await refreshRoomHistory(pool, roomId).catch(() => {});
  }
  const { rows } = await pool.query(
    `select d.id document_id,d.slug,d.title,d.source_type,d.source_url,d.publisher,d.licence,
            d.published_at,d.retrieved_at,d.visibility,d.room_id,
            c.id chunk_id,c.ordinal,c.content,c.embedding,c.embedding_model,
            ts_rank_cd(c.search, plainto_tsquery('english',$3))::float8 lexical_rank,
            (c.search @@ plainto_tsquery('english',$3)) as lexical_match
       from knowledge_chunks c join knowledge_documents d on d.id=c.document_id
      where ${ACCESS_SQL}
      order by d.updated_at desc, c.ordinal
      limit 400`,
    [userId || null, roomId, text]
  );
  if (!rows.length) {
    return { citations: [], evidence: [], coverage: { documents: 0, chunks: 0, mode: "none" }, insufficient: true };
  }
  const queryTokens = new Set(tokens(text));
  // Use the same embedding model as ingestion. If a neural embedding call
  // fails, retrieval degrades to keyword plus local vectors, never to a
  // comparison between two different vector spaces.
  let queryVector = localVector(text);
  let vectorModel = LOCAL_MODEL;
  if (config.ai.embeddingProvider === "openai" && config.ai.embeddingKey) {
    const embedded = await neuralEmbeddings([text]);
    if (embedded && embedded[0]) {
      queryVector = embedded[0];
      vectorModel = config.ai.embeddingModel;
    }
  }
  const idf = new Map();
  for (const row of rows) {
    for (const token of new Set(tokens(row.content))) idf.set(token, (idf.get(token) || 0) + 1);
  }
  const N = rows.length;
  const scored = [];
  for (const row of rows) {
    const rowTokens = new Set(tokens(row.content));
    let overlap = 0;
    let matched = 0;
    for (const token of queryTokens) {
      if (rowTokens.has(token)) {
        matched += 1;
        overlap += Math.log(1 + N / (1 + (idf.get(token) || 0)));
      }
    }
    const coverage = queryTokens.size ? matched / queryTokens.size : 0;
    const lexical = Math.min(1, overlap / Math.max(2, queryTokens.size * 1.6));
    const normalizedRank = Math.min(1, Number(row.lexical_rank || 0) * 8);
    const vector = row.embedding && row.embedding_model === vectorModel ? Math.max(0, cosine(queryVector, row.embedding)) : 0;
    // Keyword coverage stays authoritative; the vector adds recall for related
    // wording. A local hashed vector is not a semantic model, so it cannot on
    // its own make an unrelated document relevant.
    const keyword = Math.max(lexical, normalizedRank);
    const score = 0.55 * keyword + 0.25 * vector + 0.2 * coverage;
    scored.push({ ...row, score, lexical, vector, coverage, matched });
  }
  scored.sort((a, b) => b.score - a.score);
  const chosen = [];
  const perDoc = new Map();
  for (const row of scored) {
    // Evidence must share real query terms. A single common word ("cricket")
    // is not enough. A local hashed vector can never override weak keyword
    // coverage; only a configured neural embedding may retrieve on similarity.
    const neural = vectorModel !== LOCAL_MODEL;
    if (row.matched < 1) continue;
    if (!neural && row.coverage < 0.25) continue;
    if (neural && row.coverage < 0.25 && row.vector < 0.45) continue;
    if (row.score < 0.2) continue;
    const count = perDoc.get(row.document_id) || 0;
    if (count >= 2) continue;
    chosen.push(row);
    perDoc.set(row.document_id, count + 1);
    if (chosen.length >= limit) break;
  }
  if (!chosen.length) {
    return { citations: [], evidence: [], coverage: { documents: 0, chunks: 0, mode: "keyword" }, insufficient: true };
  }
  const citations = [];
  const evidence = [];
  chosen.forEach((row, i) => {
    const id = `K${i + 1}`;
    const flagged = injectionSignals(row.content);
    const published = row.published_at ? new Date(row.published_at).toISOString().slice(0, 10) : null;
    const retrieved = row.retrieved_at ? new Date(row.retrieved_at).toISOString() : null;
    const ageDays = published ? Math.max(0, Math.floor((Date.now() - new Date(`${published}T00:00:00Z`).getTime()) / 86400000)) : null;
    citations.push({
      id,
      documentId: row.document_id,
      chunkId: row.chunk_id,
      slug: row.slug,
      title: row.title,
      sourceType: row.source_type,
      sourceUrl: row.source_url,
      publisher: row.publisher,
      licence: row.licence,
      publishedAt: published,
      retrievedAt: retrieved,
      freshnessDays: ageDays,
      freshness: published ? (ageDays <= 90 ? "recent" : ageDays <= 365 ? "dated" : "old") : "undated",
      visibility: row.visibility,
      score: Number(row.score.toFixed(3)),
      snippet: row.content.slice(0, 420),
      injectionFlagged: flagged.flagged,
    });
    evidence.push({
      citationId: id,
      slug: row.slug,
      title: row.title,
      sourceType: row.source_type,
      content: row.content,
      suspiciousInstructions: flagged.flagged,
    });
  });
  return {
    citations,
    evidence,
    coverage: {
      documents: new Set(citations.map((c) => c.documentId)).size,
      chunks: citations.length,
      mode: chosen.some((r) => r.vector > 0) ? (vectorModel === LOCAL_MODEL ? "hybrid-local" : "hybrid-neural") : "keyword",
      candidates: rows.length,
    },
    insufficient: false,
  };
}

async function listSources(pool, userId, roomCode) {
  let roomId = null;
  if (roomCode) {
    const resolved = await resolveRoom(pool, roomCode, userId);
    if (resolved.error) {
      const err = new Error(resolved.error);
      err.status = resolved.status;
      throw err;
    }
    roomId = resolved.room.id;
  }
  const { rows } = await pool.query(
    `select d.slug,d.title,d.source_type,d.source_url,d.publisher,d.licence,d.published_at,
            d.retrieved_at,d.visibility,count(c.id)::int chunks
       from knowledge_documents d left join knowledge_chunks c on c.document_id=d.id
      where ${ACCESS_SQL}
      group by d.id order by d.updated_at desc limit 100`,
    [userId || null, roomId]
  );
  return rows;
}

async function factsForPlayer(pool, playerId) {
  const { rows } = await pool.query(
    `select p.id,p.name,p.sport,p.role,p.nation,p.country,p.base_price::float8,s.stats,s.source
       from players p left join player_stats s on s.player_id=p.id where p.id=$1`,
    [playerId]
  );
  return rows[0] || null;
}

async function factsForRoom(pool, code, userId) {
  const resolved = await resolveRoom(pool, code, userId);
  if (resolved.error) return null;
  const room = (
    await pool.query(
      `select r.id,r.code,r.competition,r.sport,r.status,r.purse::float8,r.squad_limit,r.min_increment::float8,
              count(l.id) filter (where l.status='sold')::int sold,
              coalesce(sum(l.price),0)::float8 total_spent
         from rooms r left join room_lots l on l.room_id=r.id
        where r.id=$1 group by r.id`,
      [resolved.room.id]
    )
  ).rows[0];
  if (!room) return null;
  const squad = (
    await pool.query(
      `select p.name,p.role,p.nation,l.price::float8
         from room_lots l join players p on p.id=l.player_id
        where l.room_id=$1 and l.buyer_id=$2 and l.status='sold' order by l.price desc`,
      [room.id, userId]
    )
  ).rows;
  return { ...room, squad, viewersSquadSize: squad.length };
}

module.exports = {
  LOCAL_MODEL,
  MAX_DOC_CHARS,
  chunkText,
  localVector,
  cosine,
  tokens,
  injectionSignals,
  validateDocument,
  ingestDocument,
  deleteDocument,
  seedPublicFiles,
  seedCatalogue,
  seedLeagues,
  seedAll,
  refreshRoomHistory,
  resolveRoom,
  search,
  listSources,
  factsForPlayer,
  factsForRoom,
};
