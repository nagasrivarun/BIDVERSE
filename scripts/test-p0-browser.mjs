/**
 * P0 browser verification: catalogue labels, demo disclosures, mode picker,
 * blocked minimum-squad completion, recovery actions and a valid completion.
 *
 * Requires Playwright (not a production dependency):
 *   npm install --no-save playwright && npx playwright install chromium
 *   BASE_URL=http://127.0.0.1:3003 node scripts/test-p0-browser.mjs
 *
 * Screenshots go to verification/p0/ and are evidence, not build output.
 */
import fs from "node:fs";
import path from "node:path";
import pg from "pg";

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3003").replace(/\/+$/, "");
const DATABASE_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const SHOTS = process.env.SHOTS || "verification/p0";
const suffix = Math.random().toString(36).slice(2, 8);
const password = "auction123";

let passed = 0;
let failed = 0;
const errors = [];
function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log("ok   " + name);
  } else {
    failed += 1;
    console.log("FAIL " + name + (detail === undefined ? "" : " — " + JSON.stringify(detail).slice(0, 500)));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    console.log("SKIP: Playwright is not installed. Run: npm install --no-save playwright && npx playwright install chromium");
    return 0;
  }

  fs.mkdirSync(SHOTS, { recursive: true });
  let browser;
  try {
    browser = await chromium.launch();
  } catch (e) {
    console.log("SKIP: the installed Chromium cannot start (missing system libraries). Use a browser host or install Playwright dependencies.");
    console.log(String(e.message || e).split("\n")[0]);
    return 0;
  }
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const guestContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  const pageErrors = [];
  for (const [label, page] of [["host", host], ["guest", guest]]) {
    page.on("pageerror", (e) => pageErrors.push(`${label}: ${e.message}`));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      // Chromium logs a failed resource load for every 4xx response. The suite
      // deliberately triggers 409 conflict responses on room actions (refused
      // Next, a Next that races the lot timer), so only those are ignored.
      // Page exceptions and all other console errors still fail the check.
      if (/^Failed to load resource: the server responded with a status of 409 \(Conflict\)$/.test(msg.text())) return;
      pageErrors.push(`${label} console: ${msg.text()}`);
    });
  }

  async function register(context, username, displayName) {
    const res = await context.request.post(BASE + "/api/auth/register", {
      data: { username, displayName, password },
    });
    if (res.status() !== 201) throw new Error(`register ${username} -> ${res.status()} ${await res.text()}`);
  }
  async function apiJson(context, method, url, data) {
    const res = await context.request.fetch(BASE + url, { method, data });
    const body = await res.json().catch(() => ({}));
    if (!res.ok()) throw new Error(`${method} ${url} -> ${res.status()} ${JSON.stringify(body)}`);
    return body;
  }
  async function shot(page, name) {
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
  }
  async function waitText(page, text, timeout = 15000) {
    await page.getByText(text, { exact: false }).first().waitFor({ timeout });
  }
  async function gotoRoom(page, code) {
    await page.goto(`${BASE}/?room=${code}`);
    await page.locator(".room-h1").waitFor({ timeout: 15000 });
  }
  async function startRoom(page, code) {
    const started = page.locator(`button[aria-label="Start the auction in room ${code}"]`);
    await started.waitFor({ timeout: 10000 });
    await started.click();
    await page.locator(".room-live", { hasText: "Auction live" }).waitFor({ timeout: 12000 });
  }
  // Click Next player until the control disappears (a blocked room or a
  // completed room hides it), so a slow resolve cannot leave the room short by
  // one lot and the assertions read the final state.
  async function nextToEnd(page, max = 10) {
    for (let i = 0; i < max; i += 1) {
      const button = page.locator('button[aria-label="Skip to the next player"]');
      if ((await button.count()) === 0) return;
      await button.click().catch(() => {});
      await sleep(900);
    }
  }

  try {
    await register(hostContext, `p0_host_${suffix}`, "P0 Host");
    await host.goto(BASE + "/");
    await host.locator(".hero-card").waitFor({ timeout: 15000 });

    /* 1. League catalogue: WPL hidden, football demos labelled. */
    await host.evaluate(() => go("leagues"));
    await host.locator("[data-league-tile]").first().waitFor({ timeout: 15000 });
    const catalogueText = await host.locator(".leagues-layout").innerText();
    check("league catalogue does not show WPL 2027", !catalogueText.includes("WPL 2027"), catalogueText.slice(0, 300));
    const tiles = await host.locator("[data-league-tile]").allInnerTexts();
    const footballTiles = tiles.filter((t) => /Premier League 2027|La Liga Draft 2027|Champions League Draft/.test(t));
    check("all three fictional football competitions are present", footballTiles.length === 3, footballTiles);
    check("every fictional football competition shows DEMO", footballTiles.every((t) => t.includes("DEMO")), footballTiles);
    await shot(host, "01-leagues-desktop");

    /* 2. League detail demo disclosure. */
    await host.evaluate(() => openLeague("La Liga Draft 2027"));
    await waitText(host, "La Liga Draft 2027");
    const leagueText = await host.locator(".dashboard, #app").first().innerText();
    check("league page labels the competition DEMO", leagueText.includes("DEMO"));
    check("league page says the clubs are fictional", leagueText.includes("Demo competition with fictional clubs"));
    check("league page says it is not the real La Liga", leagueText.includes("Not the real La Liga"));
    await shot(host, "02-league-detail-demo");

    /* 3. Auction setup demo disclosure. */
    await host.evaluate(() => startSetup("La Liga Draft 2027"));
    await waitText(host, "Competition:");
    const setupText = await host.locator(".form-card").innerText();
    check("auction setup labels the competition DEMO", setupText.includes("DEMO"));
    check("auction setup explains sample clubs, statistics and prices", setupText.includes("clubs, player statistics and prices are sample data"));
    await shot(host, "03-setup-demo");

    /* 4. Player statistics disclosure. */
    await host.evaluate(() => go("players"));
    await waitText(host, "Player Info");
    const playerText = await host.locator(".rail .profile").innerText();
    check("player page labels statistics DEMO", playerText.includes("statistics") && playerText.includes("DEMO"));
    check("player page explains the statistics are sample values", playerText.includes("Sample values. The same statistics"));
    check("player page no longer claims verified data", !playerText.includes("Verified data"));
    await shot(host, "04-player-stats-demo");

    /* 5. Auction mode picker. */
    await host.evaluate(async () => {
      await startSetup("IPL 2027");
      S.setup.team = "mumbai";
      await go("mode");
    });
    await waitText(host, "Auction mode");
    const modes = await host.locator(".choice-grid").first().locator(".choice").allInnerTexts();
    check("exactly four auction modes are offered", modes.length === 4, modes);
    check(
      "the supported modes are Mini, Mega, Custom and Practice",
      ["Mini Auction 2027", "Mega Auction", "Custom Auction", "Practice Auction"].every((m) => modes.some((t) => t.startsWith(m))),
      modes
    );
    check("Legends and Challenge are absent from the picker", !modes.join(" ").includes("Legends") && !modes.join(" ").includes("Challenge"), modes);
    await shot(host, "05-modes");

    /* 5b. Rapid Next clicks under a deliberately slow response settle one lot. */
    const raceRoom = await apiJson(hostContext, "POST", "/api/rooms", {
      competition: "IPL 2027",
      auctionMode: "Practice Auction",
      team: "mumbai",
      visibility: "Private",
      bidTimer: 5,
      purse: 100,
    });
    await gotoRoom(host, raceRoom.code);
    await startRoom(host, raceRoom.code);
    const raceBefore = (await apiJson(hostContext, "GET", `/api/rooms/${raceRoom.code}`)).auction.position;
    let nextRequests = 0;
    await host.route("**/api/rooms/*/next", async (route) => {
      nextRequests += 1;
      await sleep(900);
      await route.continue();
    });
    const nextButton = host.locator('button[aria-label="Skip to the next player"]');
    await nextButton.click();
    await sleep(150);
    check("Next player disables itself while the request is pending", await nextButton.isDisabled());
    check("the pending control is marked busy for assistive tech", (await nextButton.getAttribute("aria-busy")) === "true");
    check("the pending control says what it is doing", (await nextButton.innerText()).includes("Moving"));
    check("Pause is disabled while a Next request is pending", await host.locator('button[aria-label="Pause the auction"]').isDisabled());
    await shot(host, "12-next-pending-desktop");
    // Two more triggers land before the button is rebuilt: the lock must refuse them.
    await host.evaluate(() => {
      nextLot();
      nextLot();
    });
    await sleep(3000);
    const raceAfter = (await apiJson(hostContext, "GET", `/api/rooms/${raceRoom.code}`)).auction.position;
    check("one click and two extra triggers behind a 900 ms response settle exactly one lot", raceAfter === raceBefore + 1 && nextRequests === 1, { raceBefore, raceAfter, nextRequests });
    check("Next player is usable again after the response", (await nextButton.isDisabled()) === false);
    await host.unroute("**/api/rooms/*/next");

    // A refused Next keeps the room state and unlocks the control.
    await host.route("**/api/rooms/*/next", async (route) => {
      await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "The auction is not running" }) });
    });
    const refusedBefore = (await apiJson(hostContext, "GET", `/api/rooms/${raceRoom.code}`)).auction.position;
    await nextButton.click();
    await sleep(1200);
    const refusedAfter = (await apiJson(hostContext, "GET", `/api/rooms/${raceRoom.code}`)).auction.position;
    check("a refused Next changes no lot", refusedAfter === refusedBefore, { refusedBefore, refusedAfter });
    check("a refused Next shows the server error", (await host.locator("#toast").innerText()).includes("The auction is not running"));
    check("a refused Next unlocks the control", (await nextButton.isDisabled()) === false);
    await host.unroute("**/api/rooms/*/next");
    await nextButton.click();
    await sleep(1200);
    check("Next works again after a refused request", (await apiJson(hostContext, "GET", `/api/rooms/${raceRoom.code}`)).auction.position === refusedBefore + 1);

    /* 5c. Host controls in waiting, live, paused and completed rooms. */
    const ctrlRoom = await apiJson(hostContext, "POST", "/api/rooms", {
      competition: "IPL 2027",
      auctionMode: "Practice Auction",
      team: "punjab",
      visibility: "Private",
      bidTimer: 5,
      purse: 100,
    });
    await gotoRoom(host, ctrlRoom.code);
    const headLabels = () => host.locator("#roomRegion-head button").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
    check("a waiting room offers only Start", JSON.stringify(await headLabels()) === JSON.stringify([`Start the auction in room ${ctrlRoom.code}`]), await headLabels());
    await startRoom(host, ctrlRoom.code);
    check("a live room offers Pause and Next player", JSON.stringify(await headLabels()) === JSON.stringify(["Pause the auction", "Skip to the next player"]), await headLabels());
    await host.locator('button[aria-label="Pause the auction"]').click();
    await host.locator('button[aria-label="Resume the auction"]').waitFor({ timeout: 12000 });
    check("a paused room offers only Resume", JSON.stringify(await headLabels()) === JSON.stringify(["Resume the auction"]), await headLabels());
    await host.locator('button[aria-label="Resume the auction"]').click();
    await host.locator('button[aria-label="Skip to the next player"]').waitFor({ timeout: 12000 });
    check("resuming restores Pause and Next player", (await headLabels()).length === 2, await headLabels());
    await nextToEnd(host);
    await host.getByText("Auction complete", { exact: false }).first().waitFor({ timeout: 15000 });
    check("a completed room offers no host controls", (await headLabels()).length === 0, await headLabels());
    const completeState = await apiJson(hostContext, "GET", `/api/rooms/${ctrlRoom.code}`);
    check("the completed room is stored as complete", completeState.room.status === "complete", completeState.room.status);
    await host.setViewportSize({ width: 390, height: 844 });
    await sleep(400);
    const controlOverflow = await host.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("the completed room has no horizontal overflow at 390px", controlOverflow <= 1, controlOverflow);
    await host.setViewportSize({ width: 1440, height: 900 });

    /* 5d. A request that never answers is reconciled, not resent. */
    const silentRoom = await apiJson(hostContext, "POST", "/api/rooms", {
      competition: "IPL 2027",
      auctionMode: "Practice Auction",
      team: "lucknow",
      visibility: "Private",
      bidTimer: 25,
      purse: 100,
    });
    await gotoRoom(host, silentRoom.code);
    await startRoom(host, silentRoom.code);
    const silentBefore = (await apiJson(hostContext, "GET", `/api/rooms/${silentRoom.code}`)).auction.position;
    let silentHits = 0;
    // The route is never answered, so the browser request stays pending past the
    // 12 s client timeout. A 25 s lot timer keeps the room still meanwhile.
    await host.route("**/api/rooms/*/next", async () => {
      silentHits += 1;
    });
    await host.locator('button[aria-label="Skip to the next player"]').click();
    await sleep(13500);
    const silentToast = await host.locator("#toast").innerText();
    const silentAfter = (await apiJson(hostContext, "GET", `/api/rooms/${silentRoom.code}`)).auction.position;
    check("a silent Next is reported as not reaching the server", silentToast.includes("did not reach the server"), silentToast);
    check("a silent Next sends exactly one request", silentHits === 1, silentHits);
    check("a silent Next changes no lot", silentAfter === silentBefore, { silentBefore, silentAfter });
    check("a silent Next unlocks the controls after reconciliation", (await host.locator('button[aria-label="Skip to the next player"]').isDisabled()) === false);
    await host.unroute("**/api/rooms/*/next");

    /* 6. Blocked minimum-squad completion. */
    const minLeague = `Browser Min ${suffix}`;
    await apiJson(hostContext, "POST", "/api/leagues", {
      name: minLeague,
      sport: "cricket",
      category: "Community",
      maxSquad: 25,
      minSquad: 4,
      description: "Browser P0 minimum squad verification",
    });
    const blockedRoom = await apiJson(hostContext, "POST", "/api/rooms", {
      competition: minLeague,
      auctionMode: "Practice Auction",
      team: "mumbai",
      visibility: "Private",
      bidTimer: 5,
      purse: 100,
    });
    await register(guestContext, `p0_guest_${suffix}`, "P0 Guest");
    await guest.goto(BASE + "/");
    await guest.locator(".hero-card").waitFor({ timeout: 15000 });
    await apiJson(guestContext, "POST", "/api/rooms/join", { code: blockedRoom.code, team: "chennai" });

    await gotoRoom(host, blockedRoom.code);
    await startRoom(host, blockedRoom.code);
    const pauseLive = await host.locator('button[aria-label="Pause the auction"]').count();
    const nextLive = await host.locator('button[aria-label="Skip to the next player"]').count();
    check("an active auction still shows host Pause and Next player", pauseLive === 1 && nextLive === 1, { pauseLive, nextLive });
    await nextToEnd(host);
    await host.locator(".blocked-completion").waitFor({ timeout: 15000 });
    const blockedText = await host.locator(".blocked-completion").innerText();
    const pauseBlocked = await host.locator('button[aria-label="Pause the auction"]').count();
    const nextBlocked = await host.locator('button[aria-label="Skip to the next player"]').count();
    check("a blocked room hides host Pause and Next player", pauseBlocked === 0 && nextBlocked === 0, { pauseBlocked, nextBlocked });
    check("the blocked warning says the host controls are unavailable", blockedText.includes("Pause and Next player are unavailable"), blockedText);
    check("blocked warning names both managers", blockedText.includes("P0 Host") && blockedText.includes("P0 Guest"), blockedText);
    check("blocked warning gives the required minimum", blockedText.includes("at least 4 players"), blockedText);
    check("blocked warning explains the room cannot complete as it stands", blockedText.includes("cannot complete in its present state"), blockedText);
    check("blocked warning says the room stays open", blockedText.includes("The room stays open"), blockedText);
    const recoveryButtons = await host.locator(".blocked-actions button").allInnerTexts();
    check("recovery actions are Start a new auction, My Teams and Leave", recoveryButtons.join("|").includes("Start a new auction") && recoveryButtons.join("|").includes("Open My Teams") && recoveryButtons.join("|").includes("Leave room"), recoveryButtons);
    await shot(host, "06-blocked-completion-desktop");

    const blockedState = await apiJson(hostContext, "GET", `/api/rooms/${blockedRoom.code}`);
    check("server keeps the blocked room live", blockedState.room.status === "live" && blockedState.completion.blocked === true, blockedState.completion);
    const row = await pool.query("select status from rooms where code=$1", [blockedRoom.code]);
    check("no completion is written to the database", row.rows[0] && row.rows[0].status === "live", row.rows[0]);

    await host.setViewportSize({ width: 390, height: 844 });
    await host.locator(".blocked-completion").scrollIntoViewIfNeeded();
    await shot(host, "07-blocked-completion-mobile");
    const overflow = await host.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("blocked room has no horizontal overflow at 390px", overflow <= 1, overflow);
    check(
      "the blocked room keeps the controls hidden on mobile",
      (await host.locator('button[aria-label="Pause the auction"]').count()) === 0 && (await host.locator('button[aria-label="Skip to the next player"]').count()) === 0
    );
    check("the recovery actions stay visible on mobile", (await host.locator(".blocked-actions button").count()) === 3);

    await host.getByRole("button", { name: "Leave this room and go home" }).click();
    await host.locator(".hero-card").waitFor({ timeout: 12000 });
    check("the safe exit returns to the home page", (await host.locator(".hero-card").count()) === 1 && (await host.locator(".room-h1").count()) === 0);
    await host.setViewportSize({ width: 1440, height: 900 });

    /* 7. Valid completion still works. */
    const validLeague = `Browser Valid ${suffix}`;
    await apiJson(hostContext, "POST", "/api/leagues", {
      name: validLeague,
      sport: "cricket",
      category: "Community",
      maxSquad: 25,
      minSquad: 1,
      description: "Browser P0 valid completion verification",
    });
    const validRoom = await apiJson(hostContext, "POST", "/api/rooms", {
      competition: validLeague,
      auctionMode: "Practice Auction",
      team: "mumbai",
      visibility: "Private",
      bidTimer: 5,
      purse: 100,
    });
    await gotoRoom(host, validRoom.code);
    await startRoom(host, validRoom.code);
    await host.locator(".room-bid").click();
    await sleep(500);
    await nextToEnd(host);
    await host.getByText("Auction complete", { exact: false }).first().waitFor({ timeout: 15000 });
    const validState = await apiJson(hostContext, "GET", `/api/rooms/${validRoom.code}`);
    check("a valid auction still completes", validState.room.status === "complete", validState.room.status);
    check(
      "a completed room no longer offers Pause or Next player",
      (await host.locator('button[aria-label="Pause the auction"]').count()) === 0 && (await host.locator('button[aria-label="Skip to the next player"]').count()) === 0
    );
    await shot(host, "08-valid-completion");

    /* 8. Analytics demo disclosure after a purchase in a demo competition. */
    const demoRoom = await apiJson(hostContext, "POST", "/api/rooms", {
      competition: "La Liga Draft 2027",
      auctionMode: "Practice Auction",
      team: "fc-northstar",
      visibility: "Private",
      bidTimer: 5,
      purse: 100,
    });
    await gotoRoom(host, demoRoom.code);
    await startRoom(host, demoRoom.code);
    await host.locator(".room-bid").click();
    await sleep(6200);
    await host.evaluate(() => go("analytics"));
    await host.locator(".kpi-grid").waitFor({ timeout: 15000 });
    const analyticsText = await host.locator("#app").innerText();
    check("analytics names the demo competition", analyticsText.includes("La Liga Draft 2027") && analyticsText.includes("DEMO"), analyticsText.slice(0, 300));
    check("analytics discloses sample data", analyticsText.includes("player statistics and prices are sample data"), analyticsText.slice(0, 500));
    await shot(host, "09-analytics-demo");

    /* 9. Mobile catalogue and player pages. */
    await host.setViewportSize({ width: 390, height: 844 });
    await host.evaluate(() => go("leagues"));
    await host.locator("[data-league-tile]").first().waitFor();
    const mobileOverflow = await host.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("league catalogue has no horizontal overflow at 390px", mobileOverflow <= 1, mobileOverflow);
    await shot(host, "10-leagues-mobile");
    await host.evaluate(() => go("players"));
    await host.locator(".card-list").first().waitFor();
    const playerOverflow = await host.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("player page has no horizontal overflow at 390px", playerOverflow <= 1, playerOverflow);
    await shot(host, "11-players-mobile");

    check("no uncaught browser errors on the verified pages", pageErrors.length === 0, pageErrors.slice(0, 5));
  } finally {
    await pool.end().catch(() => {});
    await browser.close().catch(() => {});
  }
  return failed;
}

const code = await main().catch((e) => {
  console.error("FATAL", e);
  return 1;
});
console.log(`\n${passed} passed · ${failed} failed`);
for (const e of errors) console.log("error:", e);
process.exit(code || failed ? 1 : 0);
