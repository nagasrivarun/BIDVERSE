"use strict";
const { ApiError } = require("./auth");
const uploads = require("./uploads");

const CATEGORIES = ["Discussions", "Auction Strategies", "Team Reviews", "Polls", "Events", "Cricket", "Kabaddi", "Football"];
const SPORTS = ["cricket", "kabaddi", "football"];

function text(value, field, min, max) {
  const out = String(value == null ? "" : value).trim();
  if (out.length < min || out.length > max) throw new ApiError(422, `${field} must be ${min}-${max} characters`);
  return out;
}

async function audit(pool, userId, action, detail) {
  await pool.query("insert into audit_logs (user_id,action,detail) values ($1,$2,$3)", [userId, action, detail || {}]).catch(() => {});
}

async function overview(pool, userId) {
  const { rows: posts } = await pool.query(
    `select p.id,p.category,p.title,p.body,p.image_path,p.created_at,u.id author_id,u.display_name author,u.username,
            (select count(*)::int from community_likes l where l.post_id=p.id) likes,
            (select count(*)::int from community_comments c where c.post_id=p.id) comments,
            exists(select 1 from community_likes l where l.post_id=p.id and l.user_id=$1) liked
       from community_posts p join users u on u.id=p.user_id
      order by p.created_at desc limit 40`,
    [userId]
  );
  const { rows: groups } = await pool.query(
    `select g.id,g.name,g.sport,g.description,g.created_at,u.display_name owner,
            (select count(*)::int from community_group_members m where m.group_id=g.id) members,
            exists(select 1 from community_group_members m where m.group_id=g.id and m.user_id=$1) joined
       from community_groups g join users u on u.id=g.owner_id
      order by members desc, g.created_at desc limit 30`,
    [userId]
  );
  const { rows: polls } = await pool.query(
    `select p.id,p.question,p.closed,p.created_at,u.id author_id,u.display_name author,
            (select count(*)::int from community_poll_votes v where v.poll_id=p.id) votes,
            (select option_id from community_poll_votes v where v.poll_id=p.id and v.user_id=$1) my_vote,
            (select json_agg(json_build_object('id',o.id,'label',o.label,
                      'votes',(select count(*)::int from community_poll_votes v where v.option_id=o.id)) order by o.id)
               from community_poll_options o where o.poll_id=p.id) options
       from community_polls p join users u on u.id=p.user_id
      order by p.created_at desc limit 20`,
    [userId]
  );
  const { rows: events } = await pool.query(
    `select e.id,e.title,e.sport,e.description,e.starts_at,e.capacity,
            (select count(*)::int from community_event_registrations r where r.event_id=e.id) registered,
            exists(select 1 from community_event_registrations r where r.event_id=e.id and r.user_id=$1) joined
       from community_events e order by e.starts_at asc`,
    [userId]
  );
  return { posts, groups, polls, events };
}

async function postDetail(pool, postId, userId) {
  const { rows } = await pool.query(
    `select p.id,p.category,p.title,p.body,p.image_path,p.created_at,u.id author_id,u.display_name author,u.username,
            (select count(*)::int from community_likes l where l.post_id=p.id) likes,
            exists(select 1 from community_likes l where l.post_id=p.id and l.user_id=$2) liked
       from community_posts p join users u on u.id=p.user_id where p.id=$1`,
    [postId, userId]
  );
  if (!rows.length) throw new ApiError(404, "Post not found");
  const { rows: comments } = await pool.query(
    `select c.id,c.body,c.created_at,u.display_name author
       from community_comments c join users u on u.id=c.user_id
      where c.post_id=$1 order by c.id asc limit 100`,
    [postId]
  );
  return { post: rows[0], comments };
}

async function createPost(pool, user, body) {
  const category = text(body.category, "Category", 2, 30);
  if (!CATEGORIES.includes(category)) throw new ApiError(422, "Unknown community category");
  const title = text(body.title, "Title", 3, 100);
  const message = text(body.body, "Post", 1, 2000);
  // Only references created by the upload endpoint are accepted, so a client
  // cannot point a post at an arbitrary URL or path.
  const imagePath = body.imagePath ? String(body.imagePath) : null;
  if (imagePath && !/^\/uploads\/[a-z0-9-]+\.(png|jpg|webp)$/i.test(imagePath)) {
    throw new ApiError(422, "Invalid image reference");
  }
  // A path that passes the shape check may still point at no stored file, which
  // would render as a broken image in every feed. Only real uploads are accepted.
  if (imagePath && !uploads.resolveUpload(imagePath.slice("/uploads/".length))) {
    throw new ApiError(422, "Upload the image before attaching it to a post");
  }
  const { rows } = await pool.query(
    "insert into community_posts (user_id,category,title,body,image_path) values ($1,$2,$3,$4,$5) returning id",
    [user.id, category, title, message, imagePath]
  );
  await audit(pool, user.id, "community.post.create", { postId: rows[0].id, category });
  return { id: rows[0].id };
}

async function toggleLike(pool, userId, postId) {
  const post = await pool.query("select id from community_posts where id=$1", [postId]);
  if (!post.rows.length) throw new ApiError(404, "Post not found");
  const existing = await pool.query("select 1 from community_likes where post_id=$1 and user_id=$2", [postId, userId]);
  if (existing.rows.length) {
    await pool.query("delete from community_likes where post_id=$1 and user_id=$2", [postId, userId]);
  } else {
    await pool.query("insert into community_likes (post_id,user_id) values ($1,$2)", [postId, userId]);
  }
  const { rows } = await pool.query("select count(*)::int n from community_likes where post_id=$1", [postId]);
  return { liked: existing.rows.length === 0, likes: rows[0].n };
}

async function addComment(pool, userId, postId, body) {
  const message = text(body.body, "Comment", 1, 1000);
  const post = await pool.query("select id from community_posts where id=$1", [postId]);
  if (!post.rows.length) throw new ApiError(404, "Post not found");
  const { rows } = await pool.query(
    `insert into community_comments (post_id,user_id,body) values ($1,$2,$3) returning id,body,created_at`,
    [postId, userId, message]
  );
  return rows[0];
}

async function deletePost(pool, user, postId) {
  const { rows } = await pool.query("select id,user_id,image_path from community_posts where id=$1", [postId]);
  if (!rows.length) throw new ApiError(404, "Post not found");
  if (rows[0].user_id !== user.id && !["moderator", "admin"].includes(user.role)) {
    throw new ApiError(403, "Only the author or a moderator can delete this post");
  }
  await pool.query("delete from community_posts where id=$1", [postId]);
  // The upload is owned by the author; deleting it releases their quota too.
  if (rows[0].image_path) await uploads.removeImage(pool, rows[0].image_path, rows[0].user_id).catch(() => {});
  await audit(pool, user.id, "community.post.delete", { postId, moderation: rows[0].user_id !== user.id });
  return { deleted: true };
}

async function reportPost(pool, user, postId, body) {
  const reason = text(body.reason, "Reason", 3, 300);
  const post = await pool.query("select id from community_posts where id=$1", [postId]);
  if (!post.rows.length) throw new ApiError(404, "Post not found");
  try {
    await pool.query("insert into community_reports (post_id,user_id,reason) values ($1,$2,$3)", [postId, user.id, reason]);
  } catch (e) {
    if (e.code === "23505") throw new ApiError(409, "You already reported this post");
    throw e;
  }
  await audit(pool, user.id, "community.post.report", { postId, reason });
  return { reported: true };
}

async function createGroup(pool, user, body) {
  const name = text(body.name, "Group name", 3, 40);
  const sport = String(body.sport || "").toLowerCase();
  if (!SPORTS.includes(sport)) throw new ApiError(422, "Pick a sport for the group");
  const description = String(body.description || "").trim().slice(0, 200);
  try {
    const { rows } = await pool.query(
      "insert into community_groups (owner_id,name,sport,description) values ($1,$2,$3,$4) returning id",
      [user.id, name, sport, description]
    );
    await pool.query("insert into community_group_members (group_id,user_id) values ($1,$2)", [rows[0].id, user.id]);
    await audit(pool, user.id, "community.group.create", { groupId: rows[0].id });
    return { id: rows[0].id };
  } catch (e) {
    if (e.code === "23505") throw new ApiError(409, "A group with that name already exists");
    throw e;
  }
}

async function toggleGroup(pool, userId, groupId) {
  const group = await pool.query("select id from community_groups where id=$1", [groupId]);
  if (!group.rows.length) throw new ApiError(404, "Group not found");
  const member = await pool.query("select 1 from community_group_members where group_id=$1 and user_id=$2", [groupId, userId]);
  if (member.rows.length) {
    await pool.query("delete from community_group_members where group_id=$1 and user_id=$2", [groupId, userId]);
  } else {
    await pool.query("insert into community_group_members (group_id,user_id) values ($1,$2)", [groupId, userId]);
  }
  const { rows } = await pool.query("select count(*)::int n from community_group_members where group_id=$1", [groupId]);
  return { joined: member.rows.length === 0, members: rows[0].n };
}

async function createPoll(pool, user, body) {
  const question = text(body.question, "Question", 5, 140);
  const options = Array.isArray(body.options) ? body.options.map((o) => text(o, "Option", 1, 60)).filter(Boolean) : [];
  if (options.length < 2 || options.length > 6) throw new ApiError(422, "A poll needs 2-6 options");
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new ApiError(422, "Poll options must be unique");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("insert into community_polls (user_id,question) values ($1,$2) returning id", [user.id, question]);
    for (const label of options) {
      await client.query("insert into community_poll_options (poll_id,label) values ($1,$2)", [rows[0].id, label]);
    }
    await client.query("commit");
    await audit(pool, user.id, "community.poll.create", { pollId: rows[0].id });
    return { id: rows[0].id };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function votePoll(pool, userId, pollId, body) {
  const optionId = Number(body.optionId);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const poll = await client.query("select * from community_polls where id=$1 for update", [pollId]);
    if (!poll.rows.length) throw new ApiError(404, "Poll not found");
    if (poll.rows[0].closed) throw new ApiError(409, "This poll is closed");
    const option = await client.query("select 1 from community_poll_options where id=$1 and poll_id=$2", [optionId, pollId]);
    if (!option.rows.length) throw new ApiError(422, "Option does not belong to this poll");
    try {
      await client.query("insert into community_poll_votes (poll_id,user_id,option_id) values ($1,$2,$3)", [pollId, userId, optionId]);
    } catch (e) {
      if (e.code === "23505") throw new ApiError(409, "You have already voted");
      throw e;
    }
    await client.query("commit");
    return { voted: true };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function closePoll(pool, user, pollId) {
  const poll = await pool.query("select * from community_polls where id=$1", [pollId]);
  if (!poll.rows.length) throw new ApiError(404, "Poll not found");
  if (poll.rows[0].user_id !== user.id && !["moderator", "admin"].includes(user.role)) {
    throw new ApiError(403, "Only the creator or a moderator can close this poll");
  }
  await pool.query("update community_polls set closed=true where id=$1", [pollId]);
  await audit(pool, user.id, "community.poll.close", { pollId });
  return { closed: true };
}

async function toggleEvent(pool, userId, eventId) {
  const event = await pool.query("select * from community_events where id=$1", [eventId]);
  if (!event.rows.length) throw new ApiError(404, "Event not found");
  const existing = await pool.query("select 1 from community_event_registrations where event_id=$1 and user_id=$2", [eventId, userId]);
  if (existing.rows.length) {
    await pool.query("delete from community_event_registrations where event_id=$1 and user_id=$2", [eventId, userId]);
    return { joined: false };
  }
  const count = await pool.query("select count(*)::int n from community_event_registrations where event_id=$1", [eventId]);
  if (count.rows[0].n >= event.rows[0].capacity) throw new ApiError(409, "This event is full");
  await pool.query("insert into community_event_registrations (event_id,user_id) values ($1,$2)", [eventId, userId]);
  return { joined: true };
}

module.exports = {
  CATEGORIES,
  overview,
  postDetail,
  createPost,
  toggleLike,
  addComment,
  deletePost,
  reportPost,
  createGroup,
  toggleGroup,
  createPoll,
  votePoll,
  closePoll,
  toggleEvent,
  audit,
};
