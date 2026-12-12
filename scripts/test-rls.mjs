/**
 * Verifies that the RLS policies in db/migrations/004_rls.sql really isolate rows
 * when the database is accessed by a non-owner role.
 *
 * Requires a superuser/owner connection (DATABASE_URL). The temporary role is
 * removed at the end. If the connection cannot create roles, the script reports
 * that instead of pretending the policies were tested.
 */
import pg from "pg";

const DB_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const role = `bidverse_rls_test_${Math.random().toString(36).slice(2, 8)}`;
const password = `pw_${Math.random().toString(36).slice(2, 12)}`;
let passed = 0;
let failed = 0;

function expect(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`ok   ${name}`);
  } else {
    failed++;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const admin = new pg.Pool({ connectionString: DB_URL, max: 1 });
const suffix = Math.random().toString(36).slice(2, 7);
let restricted = null;

async function setUser(client, id) {
  await client.query("select set_config('bidverse.user_id', $1, false)", [String(id)]);
}

async function main() {
  const rls = await admin.query("select relname, relrowsecurity from pg_class where relname in ('users','rooms','room_members','bids') order by 1");
  expect(
    "RLS is enabled on the sensitive tables",
    rls.rows.length === 4 && rls.rows.every((r) => r.relrowsecurity === true),
    JSON.stringify(rls.rows)
  );

  // Two accounts and a room owned by A that B joined; C is a stranger.
  const a = (await admin.query(
    "insert into users (username,display_name,password_hash) values ($1,'RLS A','x:y') returning id",
    [`rls_a_${suffix}`]
  )).rows[0].id;
  const b = (await admin.query(
    "insert into users (username,display_name,password_hash) values ($1,'RLS B','x:y') returning id",
    [`rls_b_${suffix}`]
  )).rows[0].id;
  const c = (await admin.query(
    "insert into users (username,display_name,password_hash) values ($1,'RLS C','x:y') returning id",
    [`rls_c_${suffix}`]
  )).rows[0].id;
  const code = `R${suffix.toUpperCase().slice(0, 5)}`;
  const room = (await admin.query(
    `insert into rooms (code,host_id,sport,competition,auction_mode,purse,bid_timer)
     values ($1,$2,'cricket','IPL 2027','Practice Auction',100,10) returning id`,
    [code, a]
  )).rows[0].id;
  await admin.query("insert into room_members (room_id,user_id,team_id) select $1,$2,id from teams where key='mumbai'", [room, a]);
  await admin.query("insert into room_members (room_id,user_id,team_id) select $1,$2,id from teams where key='chennai'", [room, b]);

  const { rows: urlRows } = await admin.query("select current_database() db, inet_server_addr() host, inet_server_port() port");
  expect("test database is reachable", urlRows.length === 1, JSON.stringify(urlRows[0]));

  await admin.query(`create role ${role} login password '${password}' nosuperuser nocreatedb nocreaterole`);
  await admin.query(`grant usage on schema public to ${role}`);
  await admin.query(`grant select, insert, update, delete on all tables in schema public to ${role}`);
  await admin.query(`grant usage, select on all sequences in schema public to ${role}`);

  const target = new URL(DB_URL);
  target.username = role;
  target.password = password;
  restricted = new pg.Client({ connectionString: target.toString() });
  await restricted.connect();

  await setUser(restricted, a);
  const ownUser = await restricted.query("select id from users order by id");
  expect("a participant only sees their own user row", ownUser.rows.length === 1 && Number(ownUser.rows[0].id) === Number(a), JSON.stringify(ownUser.rows));

  const ownRooms = await restricted.query("select code from rooms where id=$1", [room]);
  expect("a participant can read their room", ownRooms.rows.length === 1 && ownRooms.rows[0].code === code, JSON.stringify(ownRooms.rows));

  const visibleMembers = await restricted.query("select user_id from room_members where room_id=$1", [room]);
  expect(
    "a participant only sees their own membership row",
    visibleMembers.rows.length === 1 && Number(visibleMembers.rows[0].user_id) === Number(a),
    JSON.stringify(visibleMembers.rows)
  );

  await setUser(restricted, b);
  const bRooms = await restricted.query("select code from rooms where id=$1", [room]);
  expect("the second participant also sees the shared room", bRooms.rows.length === 1, JSON.stringify(bRooms.rows));

  await setUser(restricted, c);
  const strangerRooms = await restricted.query("select code from rooms where id=$1", [room]);
  expect("a stranger cannot read the room", strangerRooms.rows.length === 0, JSON.stringify(strangerRooms.rows));
  const strangerUsers = await restricted.query("select id from users where id in ($1,$2)", [a, b]);
  expect("a stranger cannot read other accounts", strangerUsers.rows.length === 0, JSON.stringify(strangerUsers.rows));

  let insertBlocked = false;
  try {
    await restricted.query("insert into bids (room_id,player_id,user_id,amount) select $1, min(id), $2, 1 from players", [room, c]);
  } catch (e) {
    insertBlocked = /row-level security|violates/i.test(e.message);
  }
  expect("a stranger cannot write bids into the room", insertBlocked, String(insertBlocked));

  await setUser(restricted, b);
  let selfBidBlocked = false;
  try {
    await restricted.query("insert into bids (room_id,player_id,user_id,amount) select $1, min(id), $2, 1 from players", [room, a]);
  } catch (e) {
    selfBidBlocked = /row-level security|violates/i.test(e.message);
  }
  expect("a participant cannot insert a bid attributed to another user", selfBidBlocked, String(selfBidBlocked));

  await restricted.end();
  restricted = null;

  await admin.query(`drop owned by ${role}`);
  await admin.query(`drop role ${role}`);
  console.log(`\n${passed} passed · ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main()
  .catch(async (e) => {
    console.error("FATAL", e.message);
    if (/permission denied|must be superuser|not permitted/i.test(e.message)) {
      console.error("The RLS policies could not be exercised because this database user cannot create roles.");
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    if (restricted) await restricted.end().catch(() => {});
    await admin.query(`drop owned by ${role}`).catch(() => {});
    await admin.query(`drop role ${role}`).catch(() => {});
    await admin.query("delete from users where username like 'rls\\_%'").catch(() => {});
    await admin.end().catch(() => {});
  });
