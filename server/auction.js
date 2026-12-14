"use strict";
const crypto = require("node:crypto");
const { ApiError, hashPassword, verifyPassword } = require("./auth");
const { INCREMENT, MAX_SQUAD, round2, roomRow, leagueForRoom } = require("./state");
const metrics = require("./metrics");

const BID_TIMERS = new Set([5, 10, 15, 20, 25]);
const MAX_PURSE = 1000;
const SALE_PAUSE_MS = 4000;

// The only modes the engine implements. Legends and Challenge have no separate
// rule set, so they must never be accepted or advertised.
const AUCTION_MODES = [
  { id: "Mini Auction 2027", label: "Mini Auction 2027", players: 12, summary: "12-player pool with host settings" },
  { id: "Mega Auction", label: "Mega Auction", players: null, summary: "Every player in the pool" },
  { id: "Custom Auction", label: "Custom Auction", players: null, summary: "Every player, with host purse, squad and timer" },
  { id: "Practice Auction", label: "Practice Auction", players: 6, summary: "Six-player quick auction" },
];
const AUCTION_MODE_IDS = new Set(AUCTION_MODES.map((m) => m.id));
const MODE_ALIASES = new Map([
  ["mini", "Mini Auction 2027"],
  ["mini auction", "Mini Auction 2027"],
  ["mini auction 2027", "Mini Auction 2027"],
  ["mega", "Mega Auction"],
  ["mega auction", "Mega Auction"],
  ["custom", "Custom Auction"],
  ["custom auction", "Custom Auction"],
  ["practice", "Practice Auction"],
  ["practice auction", "Practice Auction"],
]);

/**
 * Normalises an auction mode to its canonical label and rejects every mode the
 * engine does not implement. Older rooms keep their stored string: this only
 * runs when a room is created.
 */
function normalizeAuctionMode(value) {
  const text = String(value == null ? "" : value).trim().replace(/\s+/g, " ");
  if (!text) throw new ApiError(422, "Pick an auction mode");
  const direct = AUCTION_MODES.find((m) => m.id.toLowerCase() === text.toLowerCase());
  if (direct) return direct.id;
  const alias = MODE_ALIASES.get(text.toLowerCase());
  if (alias) return alias;
  throw new ApiError(422, "Unknown auction mode. Use Mini Auction 2027, Mega Auction, Custom Auction or Practice Auction.");
}

/** Number of lots a mode puts on the block; null means the full player pool. */
function auctionModePool(mode) {
  const text = String(mode || "").trim();
  const found = AUCTION_MODES.find((m) => m.id.toLowerCase() === text.toLowerCase());
  if (found) return found.players != null ? found.players : 999;
  // Rooms created before the allowlist may still carry an older label.
  if (/^practice/i.test(text)) return 6;
  if (/^mini/i.test(text)) return 12;
  return 999;
}

/**
 * Finds a team only when it belongs to the given league and the league's sport.
 * This closes the gap where any team of the same sport could enter a room.
 */
async function teamInLeague(db, league, teamKey) {
  const { rows } = await db.query(
    `select t.* from teams t join league_teams lt on lt.team_id=t.id
      where lt.league_id=$1 and t.key=$2 and t.sport=$3`,
    [league.id, teamKey, league.sport]
  );
  return rows[0] || null;
}

async function leagueFor(db, room) {
  if (room.league_id) {
    const { rows } = await db.query("select * from leagues where id=$1", [room.league_id]);
    return rows[0] || null;
  }
  const { rows } = await db.query("select * from leagues where name=$1", [room.competition]);
  return rows[0] || null;
}

/**
 * Reports every manager whose sold squad is below the league minimum. An empty
 * list means the auction may complete.
 */
async function squadShortfalls(db, room) {
  const league = await leagueFor(db, room);
  const minSquad = league && league.min_squad != null ? Number(league.min_squad) : 0;
  if (!minSquad) return { minSquad: 0, shortfalls: [] };
  const { rows } = await db.query(
    `select u.display_name name, coalesce(t.name,'No team') team, count(l.id)::int squad
       from room_members m
       join users u on u.id=m.user_id
       left join teams t on t.id=m.team_id
       left join room_lots l on l.room_id=m.room_id and l.buyer_id=m.user_id and l.status='sold'
      where m.room_id=$1 and m.member_role='manager'
      group by u.display_name, t.name
     having count(l.id) < $2
      order by u.display_name`,
    [room.id, minSquad]
  );
  return { minSquad, shortfalls: rows };
}

function shortfallMessage(minSquad, shortfalls) {
  const who = shortfalls.map((s) => `${s.name} (${s.team}) has ${s.squad}`).join(", ");
  return `Auction cannot complete: every manager needs at least ${minSquad} players. ${who}.`;
}

function roomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return "P" + Array.from({ length: 5 }, () => chars[crypto.randomInt(chars.length)]).join("");
}

function assertText(value, field, min, max) {
  const text = String(value == null ? "" : value).trim();
  if (text.length < min || text.length > max) {
    throw new ApiError(422, `${field} must be ${min}-${max} characters`);
  }
  return text;
}

function validateRoomPassword(value) {
  if (value == null || String(value) === "") return null;
  const password = String(value);
  if (password.length < 4 || password.length > 64) throw new ApiError(422, "Room password must be 4-64 characters");
  return password;
}

async function createRoom(pool, user, body) {
  const competition = assertText(body.competition, "Competition", 2, 60);
  const auctionMode = normalizeAuctionMode(body.auctionMode);
  const teamKey = assertText(body.team, "Team", 2, 40);
  const visibility = body.visibility === "Private" ? "Private" : "Public";
  const bidTimer = Number(body.bidTimer);
  const purse = Number(body.purse);
  const squadLimit = body.squadLimit == null ? MAX_SQUAD : Number(body.squadLimit);
  const minIncrement = body.minIncrement == null ? INCREMENT : round2(body.minIncrement);
  const roomPassword = validateRoomPassword(body.roomPassword);
  if (!BID_TIMERS.has(bidTimer)) throw new ApiError(422, "Bid timer must be 5, 10, 15, 20 or 25 seconds");
  if (!Number.isFinite(purse) || purse < 10 || purse > MAX_PURSE) throw new ApiError(422, `Purse must be between 10 and ${MAX_PURSE} Cr`);
  if (!Number.isInteger(squadLimit) || squadLimit < 5 || squadLimit > MAX_SQUAD) throw new ApiError(422, `Squad size must be between 5 and ${MAX_SQUAD}`);
  if (!Number.isFinite(minIncrement) || minIncrement < 0.05 || minIncrement > 10) throw new ApiError(422, "Minimum increment must be between 0.05 and 10 Cr");

  const { rows: league } = await pool.query("select * from leagues where name=$1", [competition]);
  if (!league.length) throw new ApiError(422, "Unknown competition");
  if (league[0].is_listed === false) throw new ApiError(422, "This competition is not open for new rooms");
  const team = await teamInLeague(pool, league[0], teamKey);
  if (!team) throw new ApiError(422, "Pick a team from this competition");
  if (league[0].max_squad && squadLimit > Number(league[0].max_squad)) {
    throw new ApiError(422, `${competition} allows at most ${league[0].max_squad} players per squad`);
  }
  const passwordHash = roomPassword ? await hashPassword(roomPassword) : null;

  let code = roomCode();
  for (let attempt = 0; attempt < 5; attempt++) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const { rows } = await client.query(
        `insert into rooms (code,host_id,sport,competition,auction_mode,visibility,purse,bid_timer,squad_limit,min_increment,password_hash,league_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning *`,
        [code, user.id, league[0].sport, competition, auctionMode, visibility, purse, bidTimer, squadLimit, minIncrement, passwordHash, league[0].id]
      );
      await client.query("insert into room_members (room_id,user_id,team_id,member_role) values ($1,$2,$3,'manager')", [
        rows[0].id,
        user.id,
        team.id,
      ]);
      await client.query("commit");
      return { code, room: rows[0] };
    } catch (e) {
      await client.query("rollback").catch(() => {});
      if (e.code === "23505" && /code/.test(e.constraint || "")) {
        code = roomCode();
        continue;
      }
      throw e;
    } finally {
      client.release();
    }
  }
  throw new ApiError(500, "Could not allocate a room code");
}

/**
 * Joins a room either as a manager (needs a team, only before the start) or as a
 * spectator (allowed at any time, including once the auction is running).
 *
 * The room row is locked for the whole operation and the status re-read under the
 * lock, so a join racing with startAuction() cannot slip a manager in after the
 * auction has started, nor wrongly reject a spectator. The password is checked
 * before the transaction because scrypt is deliberately slow and holding the room
 * lock would stall bids and the auction tick.
 */
async function joinRoom(pool, user, body) {
  const code = assertText(body.code, "Room code", 4, 10).toUpperCase();
  const spectate = body.spectate === true;
  const teamKey = spectate ? null : assertText(body.team, "Team", 2, 40);

  const preview = await roomRow(pool, code);
  if (preview.password_hash && !(await verifyPassword(String(body.password || ""), preview.password_hash))) {
    throw new ApiError(403, "This room is password protected");
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("select * from rooms where code=$1 for update", [code]);
    const room = rows[0];
    if (!room) throw new ApiError(404, "Room not found");
    // "waiting" is the only status in which a manager may take a team.
    const started = room.status !== "waiting";
    const existing = (await client.query("select * from room_members where room_id=$1 and user_id=$2", [room.id, user.id])).rows[0];

    if (spectate) {
      if (existing) {
        await client.query("commit");
        // A manager who asks to watch keeps the manager role; there is no
        // automatic demotion, and a spectator is never promoted by watching.
        return existing.member_role === "spectator"
          ? { code, alreadyMember: true, spectating: true, late: started }
          : { code, alreadyMember: true, manager: true, spectating: false };
      }
      await client.query("insert into room_members (room_id,user_id,team_id,member_role) values ($1,$2,null,'spectator')", [room.id, user.id]);
      await client.query("commit");
      return { code, spectating: true, late: started };
    }

    if (started) {
      throw new ApiError(409, "This auction has already started. Join as a spectator to watch it.");
    }

    // The team must belong to this room's league, not merely to its sport.
    // Legacy rooms without a league row fall back to the sport check.
    const roomLeague = await leagueFor(client, room);
    const team = roomLeague
      ? await teamInLeague(client, roomLeague, teamKey)
      : (await client.query("select * from teams where key=$1 and sport=$2", [teamKey, room.sport])).rows[0];
    if (!team) throw new ApiError(422, "Pick a team from this room's competition");
    if (existing) {
      if (existing.team_id === team.id && existing.member_role === "manager") {
        await client.query("commit");
        return { code, alreadyMember: true };
      }
      // Takes a team (a spectator may do this explicitly while the room is still
      // waiting) or switches team. Never happens automatically.
      await client.query("update room_members set team_id=$3, member_role='manager' where room_id=$1 and user_id=$2", [
        room.id,
        user.id,
        team.id,
      ]);
      await client.query("commit");
      return { code, teamChanged: true };
    }
    await client.query("insert into room_members (room_id,user_id,team_id,member_role) values ($1,$2,$3,'manager')", [
      room.id,
      user.id,
      team.id,
    ]);
    await client.query("commit");
    return { code, joined: true };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    if (e && e.code === "23505") throw new ApiError(409, "That team is already taken in this room");
    throw e;
  } finally {
    client.release();
  }
}

async function startAuction(pool, code, userId, notify) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("select * from rooms where code=$1 for update", [code]);
    const room = rows[0];
    if (!room) throw new ApiError(404, "Room not found");
    if (room.host_id !== userId) throw new ApiError(403, "Only the host can start the auction");
    if (room.status !== "waiting") throw new ApiError(409, "This room has already started");
    const { rows: members } = await client.query(
      "select count(*)::int n from room_members where room_id=$1 and member_role='manager'",
      [room.id]
    );
    if (!members[0].n) throw new ApiError(409, "The room needs at least one manager");
    const lotLimit = auctionModePool(room.auction_mode);
    await client.query("delete from room_lots where room_id=$1", [room.id]);
    await client.query(
      `insert into room_lots (room_id, player_id, position)
       select $1, id, row_number() over (order by random())
         from (select id from players where sport=$2 order by random() limit $3) pool`,
      [room.id, room.sport, lotLimit]
    );
    const { rows: total } = await client.query("select count(*)::int n from room_lots where room_id=$1", [room.id]);
    if (!total[0].n) throw new ApiError(409, "No players are available for this sport");
    await client.query(
      `update rooms set status='live', current_position=1, current_bid=null, current_bidder_id=null,
              lot_phase='bidding', phase_ends_at=null, paused_at=null, lot_remaining_ms=null,
              lot_ends_at=now() + make_interval(secs => $2)
        where id=$1`,
      [room.id, room.bid_timer]
    );
    await client.query("commit");
    await notify(code);
    return { started: true, lots: total[0].n };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function placeBid(pool, code, user, amount, notify) {
  const value = round2(amount);
  if (!Number.isFinite(value) || value <= 0) throw new ApiError(422, "Enter a valid bid amount");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("select * from rooms where code=$1 for update", [code]);
    const room = rows[0];
    if (!room) throw new ApiError(404, "Room not found");
    const member = await client.query("select member_role from room_members where room_id=$1 and user_id=$2", [room.id, user.id]);
    if (!member.rows.length) throw new ApiError(403, "Only room members can bid");
    if (member.rows[0].member_role === "spectator") throw new ApiError(403, "Spectators can watch but not bid");
    if (room.status !== "live") throw new ApiError(409, room.status === "paused" ? "The auction is paused" : "The auction is not live");
    if (room.lot_phase !== "bidding" || room.current_position == null) throw new ApiError(409, "No player is on the block right now");
    if (room.lot_ends_at && new Date(room.lot_ends_at).getTime() <= Date.now()) throw new ApiError(409, "Bidding for this player has closed");

    const { rows: lots } = await client.query(
      `select l.*, p.base_price::float8 base_price, p.name, p.nation from room_lots l join players p on p.id=l.player_id
        where l.room_id=$1 and l.position=$2`,
      [room.id, room.current_position]
    );
    const lot = lots[0];
    if (!lot || lot.status !== "pending") throw new ApiError(409, "No player is on the block right now");
    const increment = Number(room.min_increment || INCREMENT);
    const nextMin = room.current_bid != null ? round2(Number(room.current_bid) + increment) : lot.base_price;
    if (value < nextMin) throw new ApiError(422, `Bid must be at least ₹${nextMin.toFixed(2)} Cr`);
    if (room.current_bidder_id === user.id) throw new ApiError(409, "You already hold the highest bid");

    const { rows: purseRows } = await client.query(
      `select coalesce(sum(price),0)::float8 spent, count(*)::int squad,
              count(*) filter (where p.nation='Overseas')::int overseas
         from room_lots l join players p on p.id=l.player_id
        where l.room_id=$1 and l.buyer_id=$2 and l.status='sold'`,
      [room.id, user.id]
    );
    const spent = purseRows[0].spent;
    const league = await leagueForRoom(client, room);
    const squadCap = Math.min(Number(room.squad_limit || MAX_SQUAD), Number(league?.max_squad || MAX_SQUAD));
    if (purseRows[0].squad >= squadCap) throw new ApiError(409, `Squad limit is ${squadCap} players`);
    if (league?.max_overseas != null && lot.nation === "Overseas" && purseRows[0].overseas >= Number(league.max_overseas)) {
      throw new ApiError(409, `League rule: maximum ${league.max_overseas} overseas players per squad`);
    }
    if (round2(spent + value) > Number(room.purse)) {
      throw new ApiError(409, `Not enough purse left (₹${round2(Number(room.purse) - spent).toFixed(2)} Cr)`);
    }

    await client.query("update rooms set current_bid=$2, current_bidder_id=$3 where id=$1", [room.id, value, user.id]);
    await client.query("insert into bids (room_id,player_id,user_id,amount) values ($1,$2,$3,$4)", [
      room.id,
      lot.player_id,
      user.id,
      value,
    ]);
    await client.query("commit");
    metrics.inc("bidverse_auction_bids_total", { result: "accepted" });
    await notify(code);
    return { bid: value, nextMin: round2(value + increment), player: lot.name };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    // Expected validation refusals are labelled separately from real faults.
    metrics.inc("bidverse_auction_bids_total", { result: e instanceof ApiError ? "rejected" : "error" });
    throw e;
  } finally {
    client.release();
  }
}

async function resolveLots(pool, notify) {
  // Paused rooms are excluded: their timers are frozen until the host resumes.
  const { rows: live } = await pool.query("select code from rooms where status='live'");
  for (const { code } of live) {
    const client = await pool.connect();
    let changed = false;
    try {
      await client.query("begin");
      const { rows } = await client.query("select * from rooms where code=$1 for update", [code]);
      const room = rows[0];
      if (!room || room.status !== "live") {
        await client.query("commit");
        continue;
      }
      if (room.lot_phase === "bidding" && room.lot_ends_at && new Date(room.lot_ends_at).getTime() <= Date.now()) {
        await decideLot(client, room);
        changed = true;
      } else if (
        (room.lot_phase === "sold" || room.lot_phase === "unsold") &&
        room.phase_ends_at &&
        new Date(room.phase_ends_at).getTime() <= Date.now()
      ) {
        const moved = await advanceLot(client, room);
        changed = true;
        if (moved.blocked) {
          // phase_ends_at was cleared, so the tick does not retry and log on
          // every pass. The host sees the shortfall through the room state.
          console.warn("[auction] completion blocked", code, moved.blocked.message);
        }
      }
      await client.query("commit");
    } catch (e) {
      await client.query("rollback").catch(() => {});
      console.error("[auction] resolve failed", code, e.message);
    } finally {
      client.release();
    }
    if (changed) await notify(code).catch(() => {});
  }
}

/** Settles the lot on the block as sold or unsold and starts the short result pause. */
async function decideLot(client, room) {
  if (room.current_bidder_id) {
    await client.query(
      `update room_lots set status='sold', price=$3, buyer_id=$4, decided_at=now()
        where room_id=$1 and position=$2 and status='pending'`,
      [room.id, room.current_position, room.current_bid, room.current_bidder_id]
    );
    await client.query("update rooms set lot_phase='sold', phase_ends_at=now() + interval '4 seconds' where id=$1", [room.id]);
  } else {
    await client.query(
      `update room_lots set status='unsold', decided_at=now()
        where room_id=$1 and position=$2 and status='pending'`,
      [room.id, room.current_position]
    );
    await client.query("update rooms set lot_phase='unsold', phase_ends_at=now() + interval '4 seconds' where id=$1", [room.id]);
  }
}

/** Moves to the next lot, or completes the auction after the final one. */
async function advanceLot(client, room) {
  const { rows: total } = await client.query("select count(*)::int n from room_lots where room_id=$1", [room.id]);
  if (room.current_position >= total[0].n) {
    // Every participating manager must reach the league minimum before the
    // room can finish. Nothing is written when the check fails, so there is no
    // partial completion; the room stays live with its result visible.
    const { minSquad, shortfalls } = await squadShortfalls(client, room);
    if (shortfalls.length) {
      await client.query("update rooms set phase_ends_at=null where id=$1", [room.id]);
      return { complete: false, blocked: { minSquad, shortfalls, message: shortfallMessage(minSquad, shortfalls) } };
    }
    await client.query(
      "update rooms set status='complete', lot_phase='complete', lot_ends_at=null, phase_ends_at=null where id=$1",
      [room.id]
    );
    return { complete: true };
  }
  await client.query(
    `update rooms set current_position=current_position+1, current_bid=null, current_bidder_id=null,
            lot_phase='bidding', phase_ends_at=null,
            lot_ends_at=now() + make_interval(secs => bid_timer)
      where id=$1`,
    [room.id]
  );
  return { complete: false };
}

async function pauseAuction(pool, code, userId, notify) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("select * from rooms where code=$1 for update", [code]);
    const room = rows[0];
    if (!room) throw new ApiError(404, "Room not found");
    if (room.host_id !== userId) throw new ApiError(403, "Only the host can pause the auction");
    if (room.status !== "live") throw new ApiError(409, "Only a live auction can be paused");
    const remaining = room.lot_ends_at ? Math.max(0, new Date(room.lot_ends_at).getTime() - Date.now()) : null;
    await client.query(
      "update rooms set status='paused', paused_at=now(), lot_remaining_ms=$2 where id=$1",
      [room.id, remaining]
    );
    await client.query("commit");
    await notify(code);
    return { paused: true, remainingMs: remaining };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function resumeAuction(pool, code, userId, notify) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("select * from rooms where code=$1 for update", [code]);
    const room = rows[0];
    if (!room) throw new ApiError(404, "Room not found");
    if (room.host_id !== userId) throw new ApiError(403, "Only the host can resume the auction");
    if (room.status !== "paused") throw new ApiError(409, "This auction is not paused");
    const remaining = Math.max(1000, Number(room.lot_remaining_ms || 0));
    await client.query(
      `update rooms set status='live', paused_at=null, lot_remaining_ms=null,
              lot_ends_at = case when lot_phase='bidding' then now() + ($2::int * interval '1 millisecond') else lot_ends_at end,
              phase_ends_at = case when lot_phase in ('sold','unsold') then now() + interval '2 seconds' else phase_ends_at end
        where id=$1`,
      [room.id, remaining]
    );
    await client.query("commit");
    await notify(code);
    return { resumed: true, remainingMs: remaining };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Host control: settle the current lot now and move on (skips the result pause). */
async function nextLot(pool, code, userId, notify) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const room = (await client.query("select * from rooms where code=$1 for update", [code])).rows[0];
    if (!room) throw new ApiError(404, "Room not found");
    if (room.host_id !== userId) throw new ApiError(403, "Only the host can move to the next player");
    if (room.status !== "live" && room.status !== "paused") throw new ApiError(409, "The auction is not running");
    if (room.status === "paused") throw new ApiError(409, "Resume the auction before moving to the next player");
    let outcome = null;
    if (room.lot_phase === "bidding") {
      outcome = room.current_bidder_id ? "sold" : "unsold";
      await decideLot(client, room);
    }
    const after = (await client.query("select * from rooms where id=$1", [room.id])).rows[0];
    const moved = await advanceLot(client, after);
    await client.query("commit");
    await notify(code);
    if (moved.blocked) throw new ApiError(409, moved.blocked.message);
    return { advanced: true, outcome, complete: moved.complete };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function updateSettings(pool, code, userId, body, notify) {
  const room = await roomRow(pool, code);
  if (room.host_id !== userId) throw new ApiError(403, "Only the host can change room settings");
  if (room.status !== "waiting") throw new ApiError(409, "Settings are locked once the auction starts");
  const bidTimer = Number(body.bidTimer);
  if (!BID_TIMERS.has(bidTimer)) throw new ApiError(422, "Bid timer must be 5, 10, 15, 20 or 25 seconds");
  await pool.query("update rooms set bid_timer=$2 where id=$1", [room.id, bidTimer]);
  await notify(code);
  return { bidTimer };
}

async function releasePlayer(pool, code, userId, lotId, notify) {
  const room = await roomRow(pool, code);
  if (room.status === "live" || room.status === "paused") throw new ApiError(409, "Players cannot be released while the auction is live");
  const { rows } = await pool.query(
    "select * from room_lots where id=$1 and room_id=$2 and buyer_id=$3 and status='sold'",
    [lotId, room.id, userId]
  );
  if (!rows.length) throw new ApiError(404, "That player is not in your squad");
  await pool.query("delete from room_lots where id=$1", [lotId]);
  await notify(code);
  return { released: true, refund: Number(rows[0].price) };
}

async function sendChat(pool, code, userId, body) {
  const room = await roomRow(pool, code);
  const member = await pool.query("select 1 from room_members where room_id=$1 and user_id=$2", [room.id, userId]);
  if (!member.rows.length) throw new ApiError(403, "Only room members can chat");
  const text = assertText(body.body, "Message", 1, 200);
  const { rows } = await pool.query(
    "insert into messages (room_id,user_id,body) values ($1,$2,$3) returning id, body, created_at",
    [room.id, userId, text]
  );
  return { id: rows[0].id, body: rows[0].body, at: rows[0].created_at };
}

module.exports = {
  BID_TIMERS,
  MAX_PURSE,
  AUCTION_MODES,
  AUCTION_MODE_IDS,
  normalizeAuctionMode,
  auctionModePool,
  teamInLeague,
  squadShortfalls,
  roomCode,
  createRoom,
  joinRoom,
  startAuction,
  placeBid,
  resolveLots,
  pauseAuction,
  resumeAuction,
  nextLot,
  updateSettings,
  releasePlayer,
  sendChat,
  decideLot,
  advanceLot,
};
