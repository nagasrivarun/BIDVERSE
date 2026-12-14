"use strict";
const { ApiError } = require("./auth");
const { round2 } = require("./state");

const MAX_TRADE = 1000;

async function rulesFor(pool, room) {
  if (!room.league_id) {
    const { rows } = await pool.query("select * from leagues where name=$1", [room.competition]);
    return rows[0] || null;
  }
  const { rows } = await pool.query("select * from leagues where id=$1", [room.league_id]);
  return rows[0] || null;
}

/**
 * Rejects a trade when either manager's team is outside the room's league.
 * Teams are already checked when a manager joins; this guards stored rows that
 * were changed outside that path. Legacy rooms without a league row are left
 * to the sport check used by the rest of the engine.
 */
async function assertMemberTeams(db, room, userIds) {
  if (!room.league_id) return;
  const { rows } = await db.query(
    `select m.user_id, t.name team
       from room_members m join teams t on t.id=m.team_id
      where m.room_id=$1 and m.user_id = any($2::bigint[])
        and not exists (select 1 from league_teams lt where lt.league_id=$3 and lt.team_id=t.id)`,
    [room.id, userIds, room.league_id]
  );
  if (rows.length) {
    throw new ApiError(409, `League rule: ${rows.map((r) => r.team).join(", ")} is not part of this competition`);
  }
}

async function squadOf(client, roomId, userId) {
  const { rows } = await client.query(
    `select count(*)::int squad,
            coalesce(sum(l.price),0)::float8 spent,
            count(*) filter (where p.nation='Overseas')::int overseas
       from room_lots l join players p on p.id=l.player_id
      where l.room_id=$1 and l.buyer_id=$2 and l.status='sold'`,
    [roomId, userId]
  );
  return rows[0];
}

async function listTrades(pool, roomId, userId) {
  const { rows } = await pool.query(
    `select t.id,t.price::float8,t.status,t.created_at,t.decided_at,t.from_user_id,t.to_user_id,
            p.name player_name,p.role player_role,
            fu.display_name from_name, tu.display_name to_name
       from trades t
       join room_lots l on l.id=t.lot_id
       join players p on p.id=l.player_id
       join users fu on fu.id=t.from_user_id
       join users tu on tu.id=t.to_user_id
      where t.room_id=$1 and (t.from_user_id=$2 or t.to_user_id=$2)
      order by t.created_at desc limit 40`,
    [roomId, userId]
  );
  return rows.map((t) => ({
    id: t.id,
    price: round2(t.price),
    status: t.status,
    player: t.player_name,
    role: t.player_role,
    from: t.from_name,
    to: t.to_name,
    fromId: t.from_user_id,
    toId: t.to_user_id,
    incoming: t.to_user_id === userId,
    outgoing: t.from_user_id === userId,
    createdAt: t.created_at,
    decidedAt: t.decided_at,
  }));
}

async function createTrade(pool, room, user, body, notify) {
  if (room.status === "live" || room.status === "paused") {
    throw new ApiError(409, "Trades are closed while the auction is live");
  }
  const lotId = Number(body.lotId);
  const toUserId = Number(body.toUserId);
  const price = round2(body.price);
  if (!Number.isFinite(price) || price < 0 || price > MAX_TRADE) throw new ApiError(422, "Enter a valid trade fee");
  if (!Number.isInteger(lotId) || !Number.isInteger(toUserId)) throw new ApiError(422, "Pick a player and a manager");

  const client = await pool.connect();
  try {
    await client.query("begin");
    const roomRow = (await client.query("select * from rooms where id=$1 for update", [room.id])).rows[0];
    const member = await client.query(
      "select 1 from room_members where room_id=$1 and user_id=$2 and member_role='manager'",
      [room.id, user.id]
    );
    if (!member.rows.length) throw new ApiError(403, "Join this room as a manager to trade players");
    if (roomRow.status === "live" || roomRow.status === "paused") throw new ApiError(409, "Trades are closed while the auction is live");
    const lot = (
      await client.query(
        "select l.*, p.nation from room_lots l join players p on p.id=l.player_id where l.id=$1 and l.room_id=$2 for update",
        [lotId, room.id]
      )
    ).rows[0];
    if (!lot || lot.status !== "sold" || lot.buyer_id !== user.id) throw new ApiError(404, "That player is not in your squad");
    const recipient = await client.query(
      "select 1 from room_members where room_id=$1 and user_id=$2 and member_role='manager'",
      [room.id, toUserId]
    );
    if (!recipient.rows.length) throw new ApiError(422, "That manager is not in this room");
    if (toUserId === user.id) throw new ApiError(422, "You cannot trade with yourself");
    await assertMemberTeams(client, roomRow, [user.id, toUserId]);

    const league = await rulesFor(pool, roomRow);
    const target = await squadOf(client, room.id, toUserId);
    const squadLimit = Math.min(Number(roomRow.squad_limit || 25), Number(league?.max_squad || 25));
    if (target.squad >= squadLimit) throw new ApiError(409, `The receiving squad is already at its ${squadLimit}-player limit`);
    if (round2(target.spent + price) > Number(roomRow.purse)) {
      throw new ApiError(409, "The receiving manager does not have enough purse left for this fee");
    }
    if (league?.max_overseas != null && lot.nation === "Overseas" && target.overseas >= Number(league.max_overseas)) {
      throw new ApiError(409, `League rule: maximum ${league.max_overseas} overseas players per squad`);
    }

    let id;
    try {
      id = (
        await client.query(
          `insert into trades (room_id,lot_id,from_user_id,to_user_id,price)
           values ($1,$2,$3,$4,$5) returning id`,
          [room.id, lotId, user.id, toUserId, price]
        )
      ).rows[0].id;
    } catch (e) {
      if (e.code === "23505") throw new ApiError(409, "There is already an open offer for this player");
      throw e;
    }
    await client.query("commit");
    await notify(room.code);
    return { id, pending: true };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function respondTrade(pool, room, user, tradeId, accept, notify) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const roomRow = (await client.query("select * from rooms where id=$1 for update", [room.id])).rows[0];
    const trade = (await client.query("select * from trades where id=$1 and room_id=$2 for update", [tradeId, room.id])).rows[0];
    if (!trade) throw new ApiError(404, "Trade not found");
    if (trade.to_user_id !== user.id) throw new ApiError(403, "Only the receiving manager can answer this offer");
    if (trade.status !== "pending") throw new ApiError(409, "This offer has already been answered");

    if (!accept) {
      await client.query("update trades set status='rejected', decided_at=now() where id=$1", [trade.id]);
      await client.query("commit");
      await notify(room.code);
      return { status: "rejected" };
    }
    if (roomRow.status === "live" || roomRow.status === "paused") throw new ApiError(409, "Trades are closed while the auction is live");

    const lot = (
      await client.query(
        "select l.*, p.nation from room_lots l join players p on p.id=l.player_id where l.id=$1 for update",
        [trade.lot_id]
      )
    ).rows[0];
    if (!lot || lot.status !== "sold" || lot.buyer_id !== trade.from_user_id) {
      throw new ApiError(409, "The player is no longer in the seller's squad");
    }
    const league = await rulesFor(pool, roomRow);
    const seller = await squadOf(client, room.id, trade.from_user_id);
    const buyer = await squadOf(client, room.id, user.id);
    const squadLimit = Math.min(Number(roomRow.squad_limit || 25), Number(league?.max_squad || 25));
    if (buyer.squad >= squadLimit) throw new ApiError(409, `Your squad is already at its ${squadLimit}-player limit`);
    if (round2(buyer.spent + Number(trade.price)) > Number(roomRow.purse)) {
      throw new ApiError(409, "You do not have enough purse left for this trade");
    }
    if (league?.min_squad != null && seller.squad - 1 < Number(league.min_squad)) {
      throw new ApiError(409, `League rule: squads must keep at least ${league.min_squad} players`);
    }
    if (league?.max_overseas != null && lot.nation === "Overseas" && buyer.overseas >= Number(league.max_overseas)) {
      throw new ApiError(409, `League rule: maximum ${league.max_overseas} overseas players per squad`);
    }

    await client.query("update room_lots set buyer_id=$2, price=$3 where id=$1", [lot.id, user.id, round2(trade.price)]);
    await client.query("update trades set status='accepted', decided_at=now() where id=$1", [trade.id]);
    await client.query(
      "update trades set status='cancelled', decided_at=now() where lot_id=$1 and status='pending' and id<>$2",
      [lot.id, trade.id]
    );
    await client.query("commit");
    await notify(room.code);
    return { status: "accepted", player: lot.player_id };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function cancelTrade(pool, room, user, tradeId, notify) {
  const { rows } = await pool.query("select * from trades where id=$1 and room_id=$2", [tradeId, room.id]);
  if (!rows.length) throw new ApiError(404, "Trade not found");
  if (rows[0].from_user_id !== user.id) throw new ApiError(403, "Only the manager who made the offer can cancel it");
  if (rows[0].status !== "pending") throw new ApiError(409, "This offer is already closed");
  await pool.query("update trades set status='cancelled', decided_at=now() where id=$1", [tradeId]);
  await notify(room.code);
  return { status: "cancelled" };
}

module.exports = { listTrades, createTrade, respondTrade, cancelTrade };
