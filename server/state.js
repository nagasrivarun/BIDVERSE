"use strict";
const { ApiError } = require("./auth");

const INCREMENT = 0.25;
const MAX_SQUAD = 25;
const round2 = (n) => Math.round(Number(n) * 100) / 100;

async function roomRow(pool, code) {
  // One row carries the host name, the current bidder name and the lot count, so
  // a room snapshot does not issue three extra queries for them.
  const { rows } = await pool.query(
    `select r.*, u.display_name host_name, b.display_name bidder_name,
            (select count(*)::int from room_lots l where l.room_id=r.id) total_lots
       from rooms r
       join users u on u.id=r.host_id
       left join users b on b.id=r.current_bidder_id
      where r.code=$1`,
    [code]
  );
  if (!rows.length) throw new ApiError(404, "Room not found");
  return rows[0];
}

async function membership(pool, roomId, userId) {
  const { rows } = await pool.query(
    `select m.*, t.name team_name, t.short team_short, t.color team_color
       from room_members m left join teams t on t.id=m.team_id
      where m.room_id=$1 and m.user_id=$2`,
    [roomId, userId]
  );
  return rows[0] || null;
}

/** League rules for a room, used by bidding limits and trade validation. */
async function leagueForRoom(db, room) {
  if (!room || (!room.league_id && !room.competition)) return null;
  const { rows } = room.league_id
    ? await db.query("select * from leagues where id=$1", [room.league_id])
    : await db.query("select * from leagues where name=$1", [room.competition]);
  return rows[0] || null;
}

function mapLeagueRules(l) {
  if (!l) return null;
  return {
    id: l.id,
    name: l.name,
    isCustom: Boolean(l.is_custom),
    maxSquad: l.max_squad == null ? null : Number(l.max_squad),
    minSquad: l.min_squad == null ? null : Number(l.min_squad),
    maxOverseas: l.max_overseas == null ? null : Number(l.max_overseas),
    isDemo: Boolean(l.is_demo),
  };
}

async function previewRoom(pool, code) {
  const room = await roomRow(pool, code);
  const { rows } = await pool.query("select count(*)::int n from room_members where room_id=$1", [room.id]);
  const league = await leagueForRoom(pool, room);
  return {
    code: room.code,
    sport: room.sport,
    competition: room.competition,
    auctionMode: room.auction_mode,
    visibility: room.visibility,
    status: room.status,
    hostName: room.host_name,
    memberCount: rows[0].n,
    bidTimer: room.bid_timer,
    passwordProtected: Boolean(room.password_hash),
    isDemo: Boolean(league && league.is_demo),
  };
}

async function roomState(pool, code, viewerId) {
  const room = await roomRow(pool, code);
  const member = await membership(pool, room.id, viewerId);
  if (!member) throw new ApiError(403, "Join this room to see its auction");

  const { rows: members } = await pool.query(
    `select m.user_id, m.member_role, u.display_name, u.username, u.avatar_path, t.name team_name, t.short, t.color,
            coalesce((select sum(l.price) from room_lots l where l.room_id=m.room_id and l.buyer_id=m.user_id and l.status='sold'),0)::float8 spent,
            coalesce((select count(*) from room_lots l where l.room_id=m.room_id and l.buyer_id=m.user_id and l.status='sold'),0)::int squad
       from room_members m
       join users u on u.id=m.user_id
       left join teams t on t.id=m.team_id
      where m.room_id=$1
      order by (m.member_role='manager') desc, m.joined_at, m.user_id`,
    [room.id]
  );

      const { rows: decided } = await pool.query(
      `select l.id, l.position, l.status, l.price::float8, l.buyer_id,
            p.id player_id, p.name, p.role, p.nation, p.country, p.base_price::float8 base_price,
            u.display_name buyer
       from room_lots l
       join players p on p.id=l.player_id
       left join users u on u.id=l.buyer_id
      where l.room_id=$1 and l.status in ('sold','unsold')
      order by l.position`,
    [room.id]
  );

  let current = null;
  if (room.current_position != null) {
    const { rows } = await pool.query(
      `select l.id, l.position, l.status, l.price::float8, l.buyer_id,
              p.id player_id, p.name, p.role, p.nation, p.country, p.base_price::float8 base_price,
              u.display_name buyer
         from room_lots l
         join players p on p.id=l.player_id
         left join users u on u.id=l.buyer_id
        where l.room_id=$1 and l.position=$2`,
      [room.id, room.current_position]
    );
    current = rows[0] || null;
  }

  const { rows: chatRows } = await pool.query(
    `select m.id, m.body, u.display_name, u.username, m.created_at
       from messages m join users u on u.id=m.user_id
      where m.room_id=$1 order by m.id desc limit 60`,
    [room.id]
  );

  const purse = Number(room.purse);
  const league = await leagueForRoom(pool, room);
  const membersOut = members.map((m) => ({
    userId: m.user_id,
    name: m.display_name,
    avatar: m.avatar_path || null,
    team: m.team_name || "Spectator",
    short: m.short || "SP",
    color: m.color || "#4b5563",
    role: m.member_role,
    spectator: m.member_role === "spectator",
    host: m.user_id === room.host_id,
    // Spectators hold no purse and no squad, so they never receive one here.
    spent: m.member_role === "spectator" ? null : round2(m.spent),
    remaining: m.member_role === "spectator" ? null : round2(purse - m.spent),
    squad: m.member_role === "spectator" ? 0 : m.squad,
  }));
  const meMember = membersOut.find((m) => m.userId === viewerId);
  const minSquad = league && league.min_squad != null ? Number(league.min_squad) : null;
  const shortfalls = minSquad == null
    ? []
    : membersOut
        .filter((m) => !m.spectator && m.squad < minSquad)
        .map((m) => ({ userId: m.userId, name: m.name, team: m.team, squad: m.squad }));

  // The final lot is not "at the end" while it is still open for bids. The
  // shortfall is only actionable after every lot has been decided.
  const atEnd = room.current_position != null && room.current_position >= room.total_lots && room.lot_phase !== "bidding";
  const blocked = atEnd && shortfalls.length > 0 && room.status !== "complete";
  const currentBid = room.current_bid != null ? round2(room.current_bid) : null;
  const increment = Number(room.min_increment || INCREMENT);
  const me = meMember
    ? {
        ...meMember,
        isHost: meMember.host,
        isSpectator: meMember.role === "spectator",
        purse: meMember.role === "spectator" ? null : purse,
      }
    : null;
  // Lazy require avoids a module cycle between state and trades.
  const trades = (await require("./trade").listTrades(pool, room.id, viewerId)).slice(0, 20);

  return {
    // Persisted room version. Clients use it to detect a missed push: a jump
    // means they fetch one authoritative snapshot instead of trusting a gap.
    rev: Number(room.rev || 0),
    room: {
      code: room.code,
      sport: room.sport,
      competition: room.competition,
      auctionMode: room.auction_mode,
      visibility: room.visibility,
      status: room.status,
      bidTimer: room.bid_timer,
      purse,
      squadLimit: room.squad_limit || MAX_SQUAD,
      minIncrement: increment,
      hostId: room.host_id,
      hostName: room.host_name,
      memberCount: membersOut.filter((m) => !m.spectator).length,
      spectatorCount: membersOut.filter((m) => m.spectator).length,
      passwordProtected: Boolean(room.password_hash),
      paused: room.status === "paused",
      league: mapLeagueRules(league),
      createdAt: room.created_at,
    },
    isHost: room.host_id === viewerId,
    viewerRole: meMember ? meMember.role : null,
    completion: {
      minSquad,
      // Only meaningful at the end of the lot list; before that, managers are
      // still allowed to be below the minimum.
      atEnd,
      blocked,
      shortfalls,
      message: blocked
        ? `Every manager needs at least ${minSquad} players. ${shortfalls.map((s) => `${s.name} (${s.team}) has ${s.squad}`).join(", ")}.`
        : null,
    },
    members: membersOut,
    me,
    trades,
    decided: decided.map((l) => ({
      id: l.id,
      position: l.position,
      status: l.status,
      price: l.price,
      buyer: l.buyer,
      // The clients key squads and bids by id: display names are not unique.
      buyerId: l.buyer_id,
      player: { id: l.player_id, name: l.name, role: l.role, nation: l.nation, country: l.country, basePrice: l.base_price },
    })),
    auction: {
      position: room.current_position,
      total: room.total_lots,
      phase: room.lot_phase,
      lotId: current ? current.id : null,
      player: current
        ? { id: current.player_id, name: current.name, role: current.role, nation: current.nation, country: current.country, basePrice: current.base_price }
        : null,
      currentBid,
      bidderId: room.current_bidder_id,
      bidderName: room.bidder_name || null,
      nextMin: current ? round2(currentBid != null ? currentBid + increment : current.base_price) : null,
      endsAt: room.status === "paused" ? null : room.lot_ends_at,
      phaseEndsAt: room.status === "paused" ? null : room.phase_ends_at,
      paused: room.status === "paused",
      remainingMs: room.status === "paused" ? room.lot_remaining_ms : null,
      currentStatus: current ? current.status : null,
      soldPrice: current && current.price != null ? current.price : null,
      soldTo: current && current.buyer ? current.buyer : null,
    },
    chat: chatRows.reverse().map((c) => ({ id: c.id, body: c.body, name: c.display_name, username: c.username, at: c.created_at })),
  };
}

async function myTeams(pool, userId, code) {
  const params = [userId];
  let codeFilter = "";
  if (code) {
    params.push(String(code).toUpperCase());
    codeFilter = "and r.code=$2";
  }
  const { rows: rooms } = await pool.query(
    `select r.*, u.display_name host_name, t.name team_name, t.short, t.color,
            coalesce(lg.is_demo,false) is_demo,
            coalesce((select sum(l.price) from room_lots l where l.room_id=r.id and l.buyer_id=$1 and l.status='sold'),0)::float8 spent,
            coalesce((select count(*) from room_lots l where l.room_id=r.id and l.buyer_id=$1 and l.status='sold'),0)::int squad,
            coalesce((select count(*) from room_lots l join players p on p.id=l.player_id where l.room_id=r.id and l.status='sold' and l.buyer_id=$1 and p.nation='Overseas'),0)::int overseas
       from rooms r
       join room_members m on m.room_id=r.id and m.user_id=$1 and m.member_role='manager'
       join teams t on t.id=m.team_id
       join users u on u.id=r.host_id
       left join leagues lg on lg.id=r.league_id
      where 1=1 ${codeFilter}
      order by r.created_at desc`,
    params
  );
  const units = [];
  for (const r of rooms) {
    const { rows: roster } = await pool.query(
      `select l.id lot_id, l.price::float8, p.id player_id, p.name, p.role, p.nation, p.country, p.base_price::float8
         from room_lots l join players p on p.id=l.player_id
        where l.room_id=$1 and l.buyer_id=$2 and l.status='sold'
        order by l.position`,
      [r.id, userId]
    );
    const { rows: lots } = await pool.query(
      "select count(*)::int total, count(*) filter (where status in ('sold','unsold'))::int decided from room_lots where room_id=$1",
      [r.id]
    );
    units.push({
      code: r.code,
      sport: r.sport,
      competition: r.competition,
      auctionMode: r.auction_mode,
      demo: Boolean(r.is_demo),
      visibility: r.visibility,
      status: r.status,
      hostName: r.host_name,
      purse: Number(r.purse),
      bidTimer: r.bid_timer,
      squadLimit: r.squad_limit || MAX_SQUAD,
      minIncrement: Number(r.min_increment || INCREMENT),
      team: { name: r.team_name, short: r.short, color: r.color },
      spent: round2(r.spent),
      remaining: round2(Number(r.purse) - r.spent),
      squadSize: r.squad,
      maxSquad: r.squad_limit || MAX_SQUAD,
      overseas: r.overseas,
      totalLots: lots[0].total,
      decidedLots: lots[0].decided,
      roster: roster.map((p) => ({
        lotId: p.lot_id,
        id: p.player_id,
        name: p.name,
        role: p.role,
        nation: p.nation,
        country: p.country,
        price: p.price,
        basePrice: p.base_price,
      })),
      createdAt: r.created_at,
    });
  }
  return units;
}

async function analytics(pool, userId, code) {
  const teams = await myTeams(pool, userId, code);
  const unit = teams[0] || null;
  if (!unit) {
    return { hasData: false, message: "Join an auction and buy players to unlock analytics." };
  }
  const roleSpend = {};
  let best = null;
  for (const p of unit.roster) {
    roleSpend[p.role] = (roleSpend[p.role] || 0) + p.price;
    const growth = p.basePrice ? ((p.price - p.basePrice) / p.basePrice) * 100 : 0;
    if (!best || growth > best.growthPct) best = { name: p.name, price: p.price, basePrice: p.basePrice, growthPct: Math.round(growth * 10) / 10 };
  }
  const roleBreakdown = Object.entries(roleSpend)
    .map(([role, spend]) => ({ role, spend: round2(spend), count: unit.roster.filter((p) => p.role === role).length }))
    .sort((a, b) => b.spend - a.spend);
  const topBuys = [...unit.roster].sort((a, b) => b.price - a.price).slice(0, 5);
  const avgBuy = unit.roster.length ? round2(unit.spent / unit.roster.length) : 0;
  const board = await leaderboard(pool, userId);
  const meRow = board.rows.find((r) => r.userId === userId);
  return {
    hasData: true,
    room: { code: unit.code, competition: unit.competition, status: unit.status, team: unit.team, demo: unit.demo },
    spent: unit.spent,
    remaining: unit.remaining,
    purse: unit.purse,
    squadSize: unit.squadSize,
    maxSquad: unit.maxSquad,
    overseas: unit.overseas,
    avgBuy,
    roleBreakdown,
    topBuys,
    bestValue: best,
    rank: meRow ? meRow.rank : null,
    points: meRow ? meRow.points : 0,
    insights: [
      unit.squadSize ? `${unit.roster.length} players bought for ₹${unit.spent.toFixed(2)} Cr.` : "No players bought yet.",
      unit.remaining >= unit.purse * 0.4 ? "More than 40% of the purse is still available." : "Most of the purse has been committed.",
      unit.overseas ? `${unit.overseas} overseas player${unit.overseas > 1 ? "s" : ""} in the squad.` : "No overseas players bought yet.",
    ],
  };
}

async function leaderboard(pool, viewerId, sport) {
  const params = [];
  let sportFilter = "";
  if (sport) {
    params.push(sport);
    sportFilter = ` and r.sport=$1`;
  }
  const { rows } = await pool.query(
    `select u.id user_id, u.display_name,
            coalesce(sum(l.price),0)::float8 value,
            count(*)::int won
       from room_lots l
       join users u on u.id=l.buyer_id
       join rooms r on r.id=l.room_id
      where l.status='sold'${sportFilter}
      group by u.id,u.display_name
      order by value desc, won desc
      limit 50`,
    params
  );
  const { rows: attempts } = await pool.query(
    `select b.user_id, count(distinct b.player_id)::int attempts
       from bids b join rooms r on r.id=b.room_id
      where 1=1${sport ? " and r.sport=$1" : ""}
      group by b.user_id`,
    params
  );
  const bidMap = new Map(attempts.map((a) => [a.user_id, a.attempts]));
  const rowsOut = rows.map((r, i) => {
    const tries = Math.max(bidMap.get(r.user_id) || 0, r.won);
    return {
      rank: i + 1,
      userId: r.user_id,
      name: r.display_name,
      value: round2(r.value),
      won: r.won,
      winPct: tries ? Math.round((r.won / tries) * 1000) / 10 : 0,
      points: Math.round(r.value * 10),
    };
  });
  const mine = rowsOut.find((r) => r.userId === viewerId) || null;
  return { rows: rowsOut, me: mine };
}

async function notifications(pool, userId) {
  const { rows } = await pool.query(
    `select l.status, l.price::float8, l.decided_at, r.code, r.competition, p.name, u.display_name buyer
       from room_lots l
       join players p on p.id=l.player_id
       join rooms r on r.id=l.room_id
       join room_members m on m.room_id=r.id and m.user_id=$1
       left join users u on u.id=l.buyer_id
      where l.status in ('sold','unsold')
      order by l.decided_at desc
      limit 8`,
    [userId]
  );
  return rows.map((r) => ({
    kind: r.status,
    text: r.status === "sold" ? `${r.name} sold to ${r.buyer} for ₹${Number(r.price).toFixed(2)} Cr` : `${r.name} went unsold`,
    room: r.code,
    competition: r.competition,
    at: r.decided_at,
  }));
}

async function home(pool) {
  const [stats, leagues, rooms] = await Promise.all([
    pool.query(`select
      (select count(*) from players)::int players,
      (select count(*) from teams)::int franchises,
      (select count(*) from rooms where status='live')::int live,
      (select count(*) from users)::int managers`),
    pool.query("select l.*, (select count(*)::int from league_teams lt where lt.league_id=l.id) teams from leagues l where l.is_listed order by l.id limit 6"),
    pool.query(
      `select r.code, r.sport, r.competition, r.auction_mode, r.status, r.visibility, r.purse::float8,
            r.bid_timer, (r.password_hash is not null) password_protected, u.display_name host_name,
            coalesce(lg.is_demo,false) demo,
            (select count(*)::int from room_members m where m.room_id=r.id and m.member_role='manager') members
       from rooms r join users u on u.id=r.host_id
       left join leagues lg on lg.id=r.league_id
        where r.visibility='Public' and r.status in ('waiting','live','paused')
        order by r.status='live' desc, r.created_at desc limit 8`
    ),
  ]);
  return {
    stats: stats.rows[0],
    leagues: leagues.rows.map(mapLeague),
    rooms: rooms.rows.map(mapRoomSummary),
  };
}

async function listLeagues(pool) {
  const { rows } = await pool.query(
    "select l.*, (select count(*)::int from league_teams lt where lt.league_id=l.id) teams from leagues l where l.is_listed order by l.id"
  );
  return rows.map(mapLeague);
}

function mapLeague(l) {
  return {
    id: l.id,
    name: l.name,
    sport: l.sport,
    category: l.category,
    mark: l.mark,
    c1: l.c1,
    c2: l.c2,
    description: l.description,
    teams: l.teams,
    isCustom: Boolean(l.is_custom),
    isDemo: Boolean(l.is_demo),
    isListed: l.is_listed !== false,
    ownerId: l.owner_id || null,
    maxSquad: l.max_squad == null ? null : Number(l.max_squad),
    minSquad: l.min_squad == null ? null : Number(l.min_squad),
    maxOverseas: l.max_overseas == null ? null : Number(l.max_overseas),
  };
}

/** Creates a custom league owned by a manager, using existing franchises of that sport. */
async function createLeague(pool, user, body) {
  const name = String(body.name || "").trim();
  if (name.length < 3 || name.length > 60) throw new ApiError(422, "League name must be 3-60 characters");
  const sport = String(body.sport || "").toLowerCase();
  if (!["cricket", "kabaddi", "football"].includes(sport)) throw new ApiError(422, "Pick a sport");
  const category = ["Domestic", "International", "Women's", "Community"].includes(body.category) ? body.category : "Community";
  const description = String(body.description || "Custom league created by a manager").trim().slice(0, 200);
  const maxSquad = body.maxSquad == null || body.maxSquad === "" ? 25 : Number(body.maxSquad);
  const maxOverseas = body.maxOverseas == null || body.maxOverseas === "" ? null : Number(body.maxOverseas);
  const minSquad = body.minSquad == null || body.minSquad === "" ? null : Number(body.minSquad);
  if (!Number.isInteger(maxSquad) || maxSquad < 5 || maxSquad > 25) throw new ApiError(422, "Max squad must be 5-25");
  if (maxOverseas != null && (!Number.isInteger(maxOverseas) || maxOverseas < 0 || maxOverseas > maxSquad)) {
    throw new ApiError(422, "Overseas limit must be between 0 and the squad limit");
  }
  if (minSquad != null && (!Number.isInteger(minSquad) || minSquad < 0 || minSquad > maxSquad)) {
    throw new ApiError(422, "Minimum squad must not exceed the squad limit");
  }
  const teamKeys = Array.isArray(body.teamKeys) ? body.teamKeys.map(String) : [];
  const { rows: teams } = await pool.query("select * from teams where sport=$1 order by id", [sport]);
  const chosen = teamKeys.length ? teams.filter((t) => teamKeys.includes(t.key)) : teams;
  if (!chosen.length) throw new ApiError(422, "Pick at least one franchise for the league");

  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query(
      `insert into leagues (name,sport,category,mark,c1,c2,description,owner_id,is_custom,max_squad,max_overseas,min_squad)
       values ($1,$2,$3,$4,'#1d4c9c','#0b2440',$5,$6,true,$7,$8,$9) returning *`,
      [name, sport, category, name.slice(0, 3).toUpperCase(), description, user.id, maxSquad, maxOverseas, minSquad]
    );
    for (const team of chosen) {
      await client.query("insert into league_teams (league_id,team_id) values ($1,$2) on conflict do nothing", [rows[0].id, team.id]);
    }
    await client.query("commit");
    return mapLeague({ ...rows[0], teams: chosen.length });
  } catch (e) {
    await client.query("rollback").catch(() => {});
    if (e.code === "23505") throw new ApiError(409, "A league with that name already exists");
    throw e;
  } finally {
    client.release();
  }
}

function mapRoomSummary(r) {
  return {
    code: r.code,
    sport: r.sport,
    competition: r.competition,
    auctionMode: r.auction_mode,
    demo: Boolean(r.demo),
    status: r.status,
    visibility: r.visibility,
    purse: Number(r.purse),
    bidTimer: r.bid_timer,
    passwordProtected: Boolean(r.password_protected),
    hostName: r.host_name,
    members: r.members,
  };
}

async function listRooms(pool, { sport, status } = {}) {
  const params = [];
  const where = ["r.visibility='Public'"];
  if (status) {
    params.push(status);
    where.push(`r.status=$${params.length}`);
  } else {
    where.push("r.status in ('waiting','live','paused')");
  }
  if (sport) { params.push(sport); where.push(`r.sport=$${params.length}`); }
  const { rows } = await pool.query(
    `select r.code, r.sport, r.competition, r.auction_mode, r.status, r.visibility, r.purse::float8,
            r.bid_timer, (r.password_hash is not null) password_protected, u.display_name host_name,
            coalesce(lg.is_demo,false) demo,
            (select count(*)::int from room_members m where m.room_id=r.id and m.member_role='manager') members
       from rooms r join users u on u.id=r.host_id
       left join leagues lg on lg.id=r.league_id
      where ${where.join(" and ")}
      order by r.status='live' desc, r.created_at desc limit 30`,
    params
  );
  return rows.map(mapRoomSummary);
}

async function leagueDetail(pool, name) {
  const { rows } = await pool.query("select * from leagues where name=$1", [name]);
  if (!rows.length) throw new ApiError(404, "League not found");
  const league = rows[0];
  const teams = await teamsFor(pool, { league: name });
  const { rows: managers } = await pool.query(
    `select u.id user_id,u.display_name, coalesce(sum(l.price),0)::float8 value, count(*)::int won
       from rooms r
       join room_lots l on l.room_id=r.id and l.status='sold'
       join users u on u.id=l.buyer_id
      where r.competition=$1
      group by u.id,u.display_name order by value desc limit 10`,
    [name]
  );
  const { rows: roomStats } = await pool.query(
    `select count(*)::int total,
            count(*) filter (where status='live')::int live,
            count(*) filter (where status='complete')::int complete
       from rooms where competition=$1`,
    [name]
  );
  return { league: mapLeague({ ...league, teams: teams.length }), teams, managers: managers.map((m) => ({ userId: m.user_id, name: m.display_name, value: round2(m.value), won: m.won })), rooms: roomStats[0] };
}

async function teamsFor(pool, { sport, league } = {}) {
  if (league) {
    const { rows } = await pool.query(
      `select t.* from league_teams lt join leagues l on l.id=lt.league_id join teams t on t.id=lt.team_id
        where l.name=$1 order by t.id`,
      [league]
    );
    return rows;
  }
  if (sport) {
    const { rows } = await pool.query("select * from teams where sport=$1 order by id", [sport]);
    return rows;
  }
  const { rows } = await pool.query("select * from teams order by sport, id");
  return rows;
}

async function players(pool, q) {
  const sport = q.sport || "cricket";
  const page = Math.max(1, Number(q.page) || 1);
  const perPage = 9;
  const where = ["sport=$1"];
  const params = [sport];
  if (q.role && q.role !== "All Roles") { params.push(q.role); where.push(`role=$${params.length}`); }
  if (q.nation === "India" || q.nation === "Indian") where.push("nation='Indian'");
  if (q.nation === "Overseas") where.push("nation='Overseas'");
  if (q.price === "Under 5 Cr") where.push("base_price < 5");
  if (q.price === "5 – 15 Cr") where.push("base_price between 5 and 15");
  if (q.price === "Above 15 Cr") where.push("base_price > 15");
  const order = q.sort === "Lowest Value" ? "base_price asc, name" : q.sort === "Name (A–Z)" ? "name asc" : "base_price desc, name";
  const countQ = await pool.query(`select count(*)::int n from players where ${where.join(" and ")}`, params);
  const { rows } = await pool.query(
    `select p.id,p.sport,p.name,p.role,p.nation,p.country,p.base_price::float8, s.stats, s.source
       from players p left join player_stats s on s.player_id=p.id
      where ${where.map((w) => w.replace(/\b(sport|role|nation|base_price)\b/g, "p.$1")).join(" and ")}
      order by ${order.replace(/\b(base_price|name)\b/g, "p.$1")} limit ${perPage} offset ${(page - 1) * perPage}`,
    params
  );
  return { rows, total: countQ.rows[0].n, page, pages: Math.max(1, Math.ceil(countQ.rows[0].n / perPage)), perPage };
}

module.exports = {
  INCREMENT,
  MAX_SQUAD,
  round2,
  roomRow,
  membership,
  leagueForRoom,
  mapLeagueRules,
  createLeague,
  previewRoom,
  roomState,
  myTeams,
  analytics,
  leaderboard,
  notifications,
  home,
  leagueDetail,
  listLeagues,
  listRooms,
  teamsFor,
  players,
};
