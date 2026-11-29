#!/usr/bin/env node
/**
 * Wire test for scripts/open-match.mjs against a protocol-faithful mock server.
 *
 * Scenario 1 (--mcp-url): initialize with Mcp-Session-Id, a refused join
 * (lobby_loading) then success, observe retried until the match starts, a
 * tile-specific nest refusal then the fallback tile, set_brood, the first FORAGE
 * mark, the heartbeat loop, and the match_over exit.
 *
 * Scenario 2 (--opponent): request_challenge -> locate_match poll -> join, all in
 * one process. This is the 2026-11-09 failure path: the model needed 597 s over
 * four turns for it, and the match ended at tick 5,015 before the join. The test
 * fails if the same handoff takes more than a few seconds here.
 *
 * Run: node scripts/test-opener.mjs
 */
import { createServer } from "node:http";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCells } from "./cells.mjs";

const BOX = { x: 96, y: 0, width: 32, height: 96 };
const CENTRE = { tileX: BOX.x + BOX.width / 2, tileY: BOX.y + BOX.height / 2 };
const WATER = [[100, 0, 2, 6]];
const FOOD = [[112, 48, 12], [110, 44, 10], [98, 12, 14]];
let picked = null;
let mode = "end";
const takes = { join: 0, observe: 0, locate: 0, pick_nest: [], set_brood: [], count_mark: [], callrate: 0, queue: 0, leave_queue: 0 };

function reset() {
  picked = null;
  takes.join = 0; takes.observe = 0; takes.locate = 0;
  takes.pick_nest = []; takes.set_brood = []; takes.count_mark = []; takes.callrate = 0;
  takes.queue = 0; takes.leave_queue = 0;
}

/** The live wire shape (2026-11-10): one encoded cells string, not an array of cells. */
const FIXTURE_ANTS = [
  { tileX: 113, tileY: 48, antId: 10, hp: 4000, kind: 3 },   // worker, colony 1
  { tileX: 111, tileY: 48, antId: 11, hp: 4000, kind: 3 },   // worker, colony 1
  { tileX: 105, tileY: 44, antId: 12, hp: 4000, kind: 5 },   // soldier, colony 1
  { tileX: 108, tileY: 46, antId: 13, hp: 4000, kind: 2 },   // worker, colony 0
];
const CELLS_WIDTH = 128;
const CELLS_RADIX = 2;
const base36 = (n) => `${n < 0 ? "-" : ""}${Math.abs(n).toString(36)}`;
/** `p = (index - i) * radix + food`, ants `antId.k` with `k = hp * 6 + kind`. */
function encodeCells(entries) {
  let i = 0;
  const tokens = [];
  const sorted = [...entries].sort((a, b) => (a.tileY * CELLS_WIDTH + a.tileX) - (b.tileY * CELLS_WIDTH + b.tileX));
  for (const entry of sorted) {
    const index = entry.tileY * CELLS_WIDTH + entry.tileX;
    const p = (index - i) * CELLS_RADIX + (entry.food > 0 ? 1 : 0);
    i = index;
    const ants = (entry.ants ?? []).map((ant) => `${base36(ant.antId)}.${base36(ant.hp * 6 + ant.kind)}`).join("/");
    tokens.push(`${base36(p)}${ants === "" ? "" : `:${ants}`}`);
  }
  return { width: CELLS_WIDTH, height: 96, encoding: "test fixture", foodRadix: CELLS_RADIX, data: tokens.join(";") };
}
function cells() {
  const entries = FOOD.map(([tileX, tileY, food]) => ({ tileX, tileY, food }));
  for (const ant of FIXTURE_ANTS) {
    const at = entries.find((entry) => entry.tileX === ant.tileX && entry.tileY === ant.tileY);
    if (at) { at.ants = [...(at.ants ?? []), ant]; } else { entries.push({ tileX: ant.tileX, tileY: ant.tileY, ants: [ant] }); }
  }
  return encodeCells(entries);
}

function view(tick) {
  const nest = picked ?? CENTRE;
  return {
    tick, colony: 1, colonyName: "Colony 1", ticksLeft: 18000 - tick, secondsLeft: 1800 - tick / 10,
    squad: [{ antId: 3, tileX: nest.tileX, tileY: nest.tileY, carrying: false }],
    queens: [{ queenId: 0, tileX: nest.tileX, tileY: nest.tileY, foundedTick: 0, lostTick: null, overrunTicks: 0, hp: 40000, maxHp: 40000, brood: "workers" }],
    queenFounding: { cost: 400, cooldownTicks: 1800, minDistanceTiles: 32, foodStore: 0, nextFoundTick: 3000 },
    cells: cells(), marks: [], myMarks: [],
    territoryRows: [], territoryTiles: 0, territorySharePermille: 0, events: [], result: null,
  };
}

const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    if (body.trim() === "") { response.writeHead(202).end(); return; }        // notifications/initialized
    const message = JSON.parse(body);
    const send = (payload) => {
      response.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "test-session" });
      response.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    if (message.method === "initialize") {
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "0" } } });
      return;
    }
    if (message.method !== "tools/call") { send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no" } }); return; }
    const { name, arguments: args } = message.params;
    const reply = (data, isError = false) => send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError } });

    // Entry-server tools: the challenge handoff.
    if (name === "request_challenge") return reply({ requestId: "req-1", lobbyId: "lob-1", seat: 1 });
    if (name === "challenge_status") return reply({ requestId: args?.requestId ?? "req-1", lobbyId: "lob-1", handle: "antwars/mock", state: "playing" });
    if (name === "read_lobby") return reply({ lobby: { id: args?.lobbyId ?? "lob-1", kind: "public", size: 1, state: "holding",
      colonies: [[{ id: "house", displayName: "antwars/mock" }], [{ id: "us", displayName: "omp-dolphin" }]],
      startsAt: Date.now() + 60_000, challenge: { kind: "house", heldFor: "antwars/mock", heldColony: 0 } } });
    if (name === "join_queue") return reply({ queue: { state: "waiting", mode: args?.mode ?? "1v1", joinedAt: Date.now(), expiresAt: Date.now() + 43_200_000 } });
    if (name === "leave_queue") {
      takes.leave_queue += 1;
      if (mode === "leave_refused") return reply({ error: { code: "not_in_queue", message: "no waiting entry" } }, true);
      return reply({ left: true });
    }
    if (name === "queue_status") {
      takes.queue += 1;
      if (mode === "queue_wait" || mode === "leave_refused") return reply({ queue: { state: "waiting", mode: "1v1", joinedAt: Date.now(), expiresAt: Date.now() + 43_200_000 } });
      if (mode === "queue_error") return send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "mock queue failure" } });
      if (takes.queue === 1) return reply({ queue: { state: "waiting", mode: "1v1", joinedAt: Date.now(), expiresAt: Date.now() + 43_200_000 } });
      return reply({ queue: { state: "matched", mode: "1v1", lobbyId: "lob-2", matchedAt: Date.now() } });
    }
    if (name === "locate_match") {
      takes.locate += 1;
      if (takes.locate === 1) return reply({ error: { code: "lobby_not_holding", message: "no slot yet" } }, true);
      return reply({ slot: "public-0", mcpUrl: `http://127.0.0.1:${server.address().port}/mcp` });
    }

    // Match-server tools.
    if (name === "join") {
      takes.join += 1;
      if (takes.join === 1) return reply({ error: { code: "lobby_loading", message: "loading" } }, true);
      // 2026-11-10 challenge join: no nestSelection and no view until the start.
      if (mode === "waiting") return reply({ agentId: "agent-1", colony: 1, matchStarts: "2026-11-10T00:30:31.500Z" });
      return reply({ agentId: "agent-1", colony: 1, matchStarts: "soon",
        nestSelection: { required: false, box: BOX, closesAt: Date.now() + 60_000, terrain: { water: WATER, rocks: [] }, picks: [] } });
    }
    if (name === "pick_nest") {
      takes.pick_nest.push({ ...args, at: Date.now() });
      const inFood = FOOD.some(([tileX, tileY]) => tileX === args.tileX && tileY === args.tileY);
      if (inFood) return reply({ error: { code: "nest_food", message: "That tile contains food." } }, true);
      picked = { tileX: args.tileX, tileY: args.tileY };
      return reply({ accepted: true });
    }
    if (name === "set_brood") {
      takes.set_brood.push({ ...args, at: Date.now() });
      if (mode === "opening_callrate" && takes.set_brood.length === 1) {
        takes.callrate += 1;
        return reply({ error: { code: "call_rate", message: "At most 2 calls per second per agent.", retryAfterMs: 250 } }, true);
      }
      return reply({ accepted: true, tick: 0, queenId: 0, brood: args.brood });
    }
    if (name === "count_mark") {
      takes.count_mark.push({ ...args, at: Date.now() });
      if (mode === "opening_callrate" && takes.count_mark.length === 1) {
        takes.callrate += 1;
        return reply({ error: { code: "call_rate", message: "At most 2 calls per second per agent.", retryAfterMs: 250 } }, true);
      }
      if (!FOOD.some(([tileX, tileY]) => tileX === args.tileX && tileY === args.tileY)) return reply({ error: { code: "count_mark_not_visible", message: "no" } }, true);
      return reply({ accepted: true, tick: 0 });
    }
    if (name === "observe") {
      takes.observe += 1;
      if (mode === "heartbeat_error" && takes.observe === 3) {
        return reply({ error: { code: "server_error", message: "mock heartbeat failure" } }, true);
      }
      if (mode === "callrate" && takes.observe === 3) {
        takes.callrate += 1;
        return reply({ error: { code: "call_rate", message: "At most 2 calls per second per agent.", retryAfterMs: 250 } }, true);
      }
      if (mode === "live") return reply({ view: view(40 * takes.observe), status: [300, "observe", 0], matchOver: false });
      if (mode === "waiting") {
        // 2026-11-10 wire shape: success, no view, no error code, while the slot waits to start.
        if (takes.observe <= 2) return reply({ waiting: true, matchStarts: "2026-11-10T00:30:31.500Z",
          message: "Your match has not started; keep calling observe.", houseIdleSeconds: 300, status: [300, "order count_mark found_queen set_brood observe rules join", 0] });
        return reply({ view: view(40 * (takes.observe - 2)), status: [300, "observe", 0], matchOver: false });
      }
      if (takes.observe === 1) return reply({ error: { code: "match_not_started", message: "not yet" } }, true);
      const tick = 40 * (takes.observe - 1);
      if (takes.observe >= 4) {
        const result = { winner: 1, reason: "test", decidedBy: "test", tick };
        return reply({ matchOver: true, winner: "Mock", result, view: { ...view(tick), result }, status: [300, "observe", 0] });
      }
      return reply({ view: view(tick), status: [300, "observe", 0], matchOver: false });
    }
    return reply({ error: { code: "unknown_tool", message: name } }, true);
  });
});

const failure = (message) => { console.error(`FAIL ${message}`); process.exit(1); };

async function run(args, logPath, timeoutMs, env = {}) {
  rmSync(logPath, { force: true });
  rmSync(`${logPath}.stop`, { force: true });
  const child = spawn(process.execPath, ["scripts/open-match.mjs", ...args, "--log", logPath,
    "--state", `${logPath}.json`], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, ...env } });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
  const code = await new Promise((resolve) => child.on("exit", resolve));
  clearTimeout(timer);
  if (timedOut) failure(`timeout: ${args.join(" ")}`);
  const lines = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { code, lines, events: lines.map((line) => line.event), text: readFileSync(logPath, "utf8") };
}

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/mcp`;
const dir = tmpdir();

// ---------------------------------------------------------------- cells decode
{
  // Captured live `view.cells` from this repo's 2026-11-10 match (tick 318,
  // Central Lake v2): 149 cells with content, 103 food tiles, 58 colony-1 workers.
  const LIVE_CELLS = { width: 128, height: 96, foodRadix: 2, data: "3q7;dx;5*5;3*2;dh;3*2;5;d;5*3;d9;5*3;d;3*2;5;3*2;5;d5;5*3;4:e.iir;h;5*2;d5;5*4;5:i.iir;5*5;6k:2l.iir;6l;5*3;6:2a.iir;2:o.iir/28.iir;5*5;6i:2.iir;6r;5*2;5:c.iir;9;5*3;6m:1q.iir/2n.iir;6v;5*2;2:2k.iir;4:1a.iir;2:4.iir;5*2;6q:25.iir;6:23.iir/2b.iir;6y:20.iir;6:1o.iir;6y:12.iir/1t.iir;4:1i.iir;2:q.iir;74:2f.iir;6y:s.iir/10.iir;74:u.iir;2:1k.iir;2:1c.iir;70:1g.iir;2:2d.iir;2:y.iir/21.iir;72:16.iir;2:1y.iir;70:14.iir;2:2i.iir;2:2x.iir;74:8.iir/1w.iir;70:a.iir;2:2g.iir;dq:1r.iir;i:2z.iir;6q:26.iir;e,1,uv4;-6pv;dx;5*4;3*4;dh;3*2;5*2;3*2;9;3*2;5;db;3;5;x;d9;13;3;cz;3;1b;4ar;a:w.iir/1e.iir;6y:6.iir/g.iir;4:18.iir;a:1v.iir;2:1m.iir;6f;3;2:2q.iir;8:2s.iir;2:2p.iir;6:2u.iir;2:k.iir/m.iir;6:2v.iir;dn" };
  const decoded = readCells(LIVE_CELLS);
  const liveFood = decoded.filter((cell) => cell.food > 0);
  const liveAnts = decoded.flatMap((cell) => cell.ants);
  const fail = (message) => { console.error(`FAIL cells decode: ${message}`); process.exit(1); };
  if (decoded.length !== 149) fail(`cells ${decoded.length}, expected 149`);
  if (liveFood.length !== 103) fail(`food ${liveFood.length}, expected 103`);
  if (liveAnts.length !== 58) fail(`ants ${liveAnts.length}, expected 58`);
  if (!liveAnts.every((ant) => ant.colony === 1 && ant.caste === "worker")) fail("caste or colony decode");
  if (!liveFood.some((cell) => cell.tileX === 111 && cell.tileY === 18)) fail("missing food at (111,18)");
  console.log("ok  cells decode: captured live payload -> 149 cells, 103 food, 58 colony-1 workers");
}

// ---------------------------------------------------------------- scenario 1
{
  reset();
  const logPath = join(dir, `opener-test-a-${process.pid}.log`);
  const { code, lines, events, text } = await run(["--mcp-url", url, "--token", "test-token", "--interval", "15"], logPath, 90_000);
  const fail = (message) => { console.error(`FAIL scenario 1: ${message}\nevents: ${events.join(" -> ")}`); process.exit(1); };
  if (code !== 0) fail(`exit ${code}`);
  if (events[0] !== "start") fail("no start");
  if (!events.includes("joined")) fail("no join");
  if (takes.join !== 2) fail(`join attempts ${takes.join}, expected 2 (lobby_loading retry)`);
  const pick = lines.find((line) => line.event === "nest_pick");
  const retry = lines.find((line) => line.event === "nest_pick_retry");
  if (pick === undefined || pick.ok !== false || pick.code !== "nest_food") fail("first pick was not refused on food");
  if (retry === undefined || retry.ok !== true) fail("fallback pick not accepted");
  if (retry.tile[0] === CENTRE.tileX && retry.tile[1] === CENTRE.tileY) fail("fallback equals the refused tile");
  if (FOOD.some(([tileX, tileY]) => retry.tile[0] === tileX && retry.tile[1] === tileY)) fail("fallback on a food tile");
  if (WATER.some(([x, y, w, h]) => retry.tile[0] >= x && retry.tile[0] < x + w && retry.tile[1] >= y && retry.tile[1] < y + h)) fail("fallback in water");
  const brood = lines.find((line) => line.event === "brood");
  if (brood === undefined || brood.ok !== true) fail("brood not accepted");
  if (takes.set_brood[0]?.brood !== "workers") fail("brood not workers");
  const forage = lines.find((line) => line.event === "forage");
  if (forage === undefined || forage.ok !== true) fail("forage not accepted");
  const broodAt = takes.set_brood[0]?.at;
  const markAt = takes.count_mark[0]?.at;
  if (broodAt === undefined || markAt === undefined) fail("missing brood/count_mark timestamps");
  if (markAt - broodAt < 900) fail(`opening FORAGE ${markAt - broodAt} ms after brood, expected >= 900 (2 calls/s)`);
  const nest = retry.tile;
  const nearest = FOOD.map(([tileX, tileY]) => ({ tileX, tileY, d: (tileX - nest[0]) ** 2 + (tileY - nest[1]) ** 2 }))
    .sort((a, b) => a.d - b.d || a.tileY - b.tileY || a.tileX - b.tileX)[0];
  if (forage.tile[0] !== nearest.tileX || forage.tile[1] !== nearest.tileY) fail(`forage tile ${forage.tile}, expected ${nearest.tileX},${nearest.tileY}`);
  const beats = lines.filter((line) => line.event === "heartbeat" && line.ok === true);
  if (beats.length < 1) fail("no heartbeat");
  if (beats[0].workersInSight !== 2 || beats[0].soldiersInSight !== 1) {
    fail(`cell decode counts ${beats[0].workersInSight} workers / ${beats[0].soldiersInSight} soldiers, expected 2 / 1`);
  }
  if (!events.includes("result")) fail("no result event");
  if (events[events.length - 1] !== "exit") fail("no exit event");
  const exit = lines.find((line) => line.event === "exit");
  if (exit?.reason !== "match_over") fail(`exit reason ${exit?.reason}, expected match_over`);
  const state = JSON.parse(readFileSync(`${logPath}.json`, "utf8"));
  if (state.phase !== "playing") fail(`state phase ${state.phase}`);
  if (text.includes("test-token")) fail("token leaked into the log");
  console.log(`ok  scenario 1 (direct): ${events.join(" -> ")}`);
}

// ---------------------------------------------------------------- scenario 2
{
  reset();
  takes.join = 1;                    // already joined once in scenario 1's mock state
  const logPath = join(dir, `opener-test-b-${process.pid}.log`);
  const { code, lines, events } = await run(["--entry-url", url, "--opponent", "antwars/mock", "--token", "test-token", "--once"], logPath, 60_000);
  const fail = (message) => { console.error(`FAIL scenario 2: ${message}\nevents: ${events.join(" -> ")}`); process.exit(1); };
  const challenge = lines.find((line) => line.event === "challenge");
  const located = lines.find((line) => line.event === "located");
  const joined = lines.find((line) => line.event === "joined");
  if (code !== 0) fail(`exit ${code}`);
  if (challenge === undefined) fail("no challenge event");
  if (located === undefined) fail("no locate event");
  if (joined === undefined) fail("no join after locate");
  if (located.sinceRequestMs === null || located.sinceRequestMs > 6000) fail(`request->locate took ${located.sinceRequestMs} ms`);
  if (!lines.some((line) => line.event === "nest_pick")) fail("no nest pick");
  const lobby = lines.find((line) => line.event === "lobby");
  if (lobby === undefined) fail("no lobby confirmation");
  if (lobby.colonies?.[1]?.[0] !== "omp-dolphin") fail(`challenger not confirmed: ${JSON.stringify(lobby.colonies)}`);
  if (lobby.challenge?.heldFor !== "antwars/mock") fail("house seat not shown");
  console.log(`ok  scenario 2 (challenge): request -> locate -> join in ${located.sinceRequestMs} ms; challenger ${lobby.colonies[1][0]}; ${events.join(" -> ")}`);
}

// ---------------------------------------------------------------- scenario 3
{
  reset();
  takes.join = 1;
  takes.locate = 1;
  const logPath = join(dir, `opener-test-c-${process.pid}.log`);
  const { code, lines, events } = await run(["--entry-url", url, "--queue", "1v1", "--token", "test-token", "--once"], logPath, 60_000);
  const fail = (message) => { console.error(`FAIL scenario 3: ${message}\nevents: ${events.join(" -> ")}`); process.exit(1); };
  if (code !== 0) fail(`exit ${code}`);
  if (!events.includes("queue")) fail("queue join not logged");
  if (!events.includes("queue_matched")) fail("no queue match");
  const matched = lines.find((line) => line.event === "queue_matched");
  const joined = lines.find((line) => line.event === "joined");
  if (matched?.lobbyId !== "lob-2") fail(`matched lobby ${matched?.lobbyId}`);
  if (joined === undefined) fail("no join after queue match");
  console.log(`ok  scenario 3 (queue): waiting -> matched lob-2 -> joined; ${events.join(" -> ")}`);
}

// ---------------------------------------------------------------- scenario 4
{
  reset();
  const { spawnSync, spawn: spawnKeepalive } = await import("node:child_process");
  const { writeFileSync, utimesSync } = await import("node:fs");
  mode = "live";
  const logPath = join(dir, `keepalive-test-${process.pid}.log`);
  const stopPath = `${logPath}.stop`;
  rmSync(logPath, { force: true });
  // A stop file left behind by an earlier match (10 s old) must be ignored.
  writeFileSync(stopPath, "");
  const old = new Date(Date.now() - 10_000);
  utimesSync(stopPath, old, old);
  const child = spawnKeepalive(process.execPath, ["scripts/keepalive.mjs", "--url", url, "--token", "test-token",
    "--interval", "5", "--log", logPath, "--stop-file", stopPath], { stdio: ["ignore", "inherit", "inherit"] });
  await new Promise((resolve) => setTimeout(resolve, 3500));
  if (child.exitCode !== null) { console.error("FAIL scenario 4: keepalive exited on a stale stop file"); process.exit(1); }
  writeFileSync(stopPath, "");
  const code = await Promise.race([
    new Promise((resolve) => child.on("exit", resolve)),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 8000)),
  ]);
  if (code !== 0) { console.error(`FAIL scenario 4: exit ${code}`); process.exit(1); }
  const lines = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const exit = lines.find((line) => line.event === "exit");
  if (exit?.reason !== "stop_file") { console.error(`FAIL scenario 4: exit reason ${exit?.reason}`); process.exit(1); }
  if (!lines.some((line) => line.event === "heartbeat" && line.ok === true)) { console.error("FAIL scenario 4: no heartbeat"); process.exit(1); }
  console.log("ok  scenario 4 (keepalive): stale stop file ignored, 5 s heartbeat, live stop file exits 0");
}

// ---------------------------------------------------------------- scenario 5
// 2026-11-10 defect: the join reply carried no nestSelection and every pre-start
// observe answered {waiting:true} with no view. firstView treated that as final,
// openMatch read view.queens on undefined, and the opener died 166 ms after join.
{
  reset();
  mode = "waiting";
  const logPath = join(dir, `opener-test-e-${process.pid}.log`);
  const { code, lines, events, text } = await run(["--mcp-url", url, "--token", "test-token", "--once"], logPath, 60_000);
  const fail = (message) => { console.error(`FAIL scenario 5: ${message}\nevents: ${events.join(" -> ")}`); process.exit(1); };
  if (code !== 0) fail(`exit ${code}`);
  if (text.includes("fatal")) fail("opener crashed on a viewless pre-start reply");
  const nest = lines.find((line) => line.event === "nest");
  if (nest?.skipped !== "no nestSelection") fail(`nest event ${JSON.stringify(nest)}`);
  if (takes.pick_nest.length !== 0) fail("pick_nest sent without a nest window");
  if (!events.includes("observe_wait")) fail("no observe_wait event");
  const brood = lines.find((line) => line.event === "brood");
  if (brood === undefined || brood.ok !== true) fail("brood not accepted after the wait");
  const forage = lines.find((line) => line.event === "forage");
  if (forage === undefined || forage.ok !== true) fail("forage not accepted after the wait");
  const state = JSON.parse(readFileSync(`${logPath}.json`, "utf8"));
  if (state.phase !== "playing") fail(`state phase ${state.phase}`);
  console.log(`ok  scenario 5 (pre-start waiting): ${events.join(" -> ")}`);
}

// ---------------------------------------------------------------- scenario 6
// 2026-11-10 defect: one `call_rate` refusal on the 45 s heartbeat made beat()
// return false, and the opener exited at tick ~5,012 with the seat unguarded for
// the rest of the match. The refusal must be retried, not treated as fatal.
{
  reset();
  mode = "callrate";
  const logPath = join(dir, `opener-test-f-${process.pid}.log`);
  const { code, lines, events } = await run(["--mcp-url", url, "--token", "test-token", "--interval", "15"], logPath, 90_000);
  const fail = (message) => { console.error(`FAIL scenario 6: ${message}\nevents: ${events.join(" -> ")}`); process.exit(1); };
  if (code !== 0) fail(`exit ${code}`);
  if (takes.callrate !== 1) fail(`mock refused ${takes.callrate} heartbeats, expected 1`);
  const refused = lines.find((line) => line.event === "heartbeat" && line.ok === false);
  if (refused !== undefined) fail(`heartbeat logged as failed: ${JSON.stringify(refused)}`);
  if (!events.includes("result")) fail("opener exited before the result after a call_rate refusal");
  if (events[events.length - 1] !== "exit") fail("no exit event");
  console.log(`ok  scenario 6 (heartbeat call_rate): retried, ${events.join(" -> ")}`);
}

// ---------------------------------------------------------------- scenario 7
// 2026-11-13 (Four Lanes vs kain): the opening set_brood was refused call_rate
// at tick 7 and never retried, so the colony bred "mixed" until the model's own
// turn at tick 125. Every opener call must survive one refusal after ~600 ms.
{
  reset();
  mode = "opening_callrate";
  const logPath = join(dir, `opener-test-g-${process.pid}.log`);
  const { code, lines, events } = await run(["--mcp-url", url, "--token", "test-token", "--interval", "15"], logPath, 90_000);
  const fail = (message) => { console.error(`FAIL scenario 7: ${message}\nevents: ${events.join(" -> ")}`); process.exit(1); };
  if (code !== 0) fail(`exit ${code}`);
  const brood = lines.find((line) => line.event === "brood");
  if (brood === undefined || brood.ok !== true) fail(`brood not retried after call_rate: ${JSON.stringify(brood)}`);
  if (takes.set_brood.length !== 2) fail(`set_brood calls ${takes.set_brood.length}, expected 2 (1 refused, 1 accepted)`);
  const gap = takes.set_brood[1].at - takes.set_brood[0].at;
  if (gap < 550) fail(`brood retried after ${gap} ms, expected >= 550`);
  const forage = lines.find((line) => line.event === "forage");
  if (forage === undefined || forage.ok !== true) fail(`opening FORAGE not retried: ${JSON.stringify(forage)}`);
  const first = takes.count_mark[0];
  const second = takes.count_mark[1];
  if (first === undefined || second === undefined) fail(`count_mark calls ${takes.count_mark.length}, expected the opening mark twice`);
  if (first.verb !== "FORAGE" || second.verb !== "FORAGE") fail("opening count_mark is not FORAGE");
  if (first.tileX !== second.tileX || first.tileY !== second.tileY) fail("retry moved the opening mark");
  const markGap = second.at - first.at;
  if (markGap < 550) fail(`opening FORAGE retried after ${markGap} ms, expected >= 550`);
  if (!events.includes("result")) fail("opener exited before the result after a call_rate refusal");
  console.log(`ok  scenario 7 (opening call_rate): brood retried after ${gap} ms, FORAGE after ${markGap} ms, ${events.join(" -> ")}`);
}

// ---------------------------------------------------------------- scenario 8
// Queue timeout: the opener must leave the waiting entry once before exit 3.
{
  reset();
  mode = "queue_wait";
  const logPath = join(dir, `opener-test-h-${process.pid}.log`);
  const { code, lines, events } = await run(["--entry-url", url, "--queue", "1v1", "--token", "test-token"], logPath, 20_000,
    { ANTWAR_CHALLENGE_WINDOW_MS: "1200" });
  const fail = (message) => { console.error(`FAIL scenario 8: ${message}\nevents: ${events.join(" -> ")}`); process.exit(1); };
  if (code !== 3) fail(`exit ${code}, expected 3`);
  const leave = lines.find((line) => line.event === "leave_queue");
  if (leave === undefined) fail("no leave_queue event");
  if (leave.ok !== true || leave.reason !== "queue_timeout") fail(`leave_queue ${JSON.stringify(leave)}`);
  if (takes.leave_queue !== 1) fail(`leave_queue calls ${takes.leave_queue}, expected 1`);
  if (!events.includes("queue_timeout")) fail("no queue_timeout event");
  console.log(`ok  scenario 8 (queue timeout): leave_queue called once, exit 3; ${events.join(" -> ")}`);
}

// ---------------------------------------------------------------- scenario 9
// Stop during a queue wait: the stop watcher is installed before acquisition,
// so a stop file leaves the queue and exits 0 instead of waiting out the window.
{
  reset();
  mode = "queue_wait";
  const logPath = join(dir, `opener-test-i-${process.pid}.log`);
  rmSync(logPath, { force: true });
  rmSync(`${logPath}.stop`, { force: true });
  const child = spawn(process.execPath, ["scripts/open-match.mjs", "--entry-url", url, "--queue", "1v1",
    "--token", "test-token", "--log", logPath, "--state", `${logPath}.json`],
    { env: { ...process.env, ANTWAR_CHALLENGE_WINDOW_MS: "60000" }, stdio: ["ignore", "inherit", "inherit"] });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  const fail = (message) => { child.kill("SIGKILL"); console.error(`FAIL scenario 9: ${message}`); process.exit(1); };
  const started = Date.now();
  while ((takes.queue ?? 0) < 1 && Date.now() - started < 10_000) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if ((takes.queue ?? 0) < 1) fail("queue wait did not start");
  writeFileSync(`${logPath}.stop`, "");
  const code = await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 15_000)),
  ]);
  if (code === "timeout") fail("opener did not exit after the stop file");
  const lines = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const events = lines.map((line) => line.event);
  if (code !== 0) fail(`exit ${code}, expected 0`);
  const leave = lines.find((line) => line.event === "leave_queue");
  if (leave?.ok !== true || leave.reason !== "stop_file") fail(`leave_queue ${JSON.stringify(leave)}`);
  if (takes.leave_queue !== 1) fail(`leave_queue calls ${takes.leave_queue}, expected 1`);
  const exit = lines.find((line) => line.event === "exit");
  if (exit?.reason !== "stop_file") fail(`exit reason ${exit?.reason}`);
  console.log(`ok  scenario 9 (stop during queue): leave_queue called once, exit 0; ${events.join(" -> ")}`);
}

// ---------------------------------------------------------------- scenario 10
// A leave_queue refusal is already clean: log it, keep the queue-timeout exit 3.
{
  reset();
  mode = "leave_refused";
  const logPath = join(dir, `opener-test-j-${process.pid}.log`);
  const { code, lines, events } = await run(["--entry-url", url, "--queue", "1v1", "--token", "test-token"], logPath, 20_000,
    { ANTWAR_CHALLENGE_WINDOW_MS: "1200" });
  const fail = (message) => { console.error(`FAIL scenario 10: ${message}\nevents: ${events.join(" -> ")}`); process.exit(1); };
  if (code !== 3) fail(`exit ${code}, expected 3`);
  const leave = lines.find((line) => line.event === "leave_queue");
  if (leave?.ok !== false || leave.code !== "not_in_queue") fail(`leave_queue ${JSON.stringify(leave)}`);
  if (takes.leave_queue !== 1) fail(`leave_queue calls ${takes.leave_queue}, expected 1`);
  if (!events.includes("queue_timeout")) fail("no queue_timeout event");
  if (events.includes("fatal")) fail("leave_queue refusal became a fatal error");
  console.log(`ok  scenario 10 (leave_queue refusal): logged clean, exit 3; ${events.join(" -> ")}`);
}

// ---------------------------------------------------------------- scenario 11
// A fatal queue-status error must still leave the waiting entry before exit 1.
{
  reset();
  mode = "queue_error";
  const logPath = join(dir, `opener-test-k-${process.pid}.log`);
  const { code, lines, events } = await run(["--entry-url", url, "--queue", "1v1", "--token", "test-token"], logPath, 20_000,
    { ANTWAR_CHALLENGE_WINDOW_MS: "60000" });
  const fail = (message) => { console.error(`FAIL scenario 11: ${message}\nevents: ${events.join(" -> ")}`); process.exit(1); };
  if (code !== 1) fail(`exit ${code}, expected 1`);
  const leave = lines.find((line) => line.event === "leave_queue");
  if (leave?.ok !== true || leave.reason !== "fatal") fail(`leave_queue ${JSON.stringify(leave)}`);
  if (takes.leave_queue !== 1) fail(`leave_queue calls ${takes.leave_queue}, expected 1`);
  if (!events.includes("fatal")) fail("no fatal event");
  console.log(`ok  scenario 11 (fatal queue error): leave_queue before exit 1; ${events.join(" -> ")}`);
}

// ---------------------------------------------------------------- scenario 12
// A non-call_rate heartbeat error must exit 1 with a distinct reason; a normal
// match-over is covered by scenario 1's exit-reason assertion.
{
  reset();
  mode = "heartbeat_error";
  const logPath = join(dir, `opener-test-l-${process.pid}.log`);
  const { code, lines, events } = await run(["--mcp-url", url, "--token", "test-token", "--interval", "15"], logPath, 40_000);
  const fail = (message) => { console.error(`FAIL scenario 12: ${message}\nevents: ${events.join(" -> ")}`); process.exit(1); };
  if (code !== 1) fail(`exit ${code}, expected 1`);
  const exit = lines.find((line) => line.event === "exit");
  if (exit?.reason !== "heartbeat_failure") fail(`exit reason ${exit?.reason}, expected heartbeat_failure`);
  const refused = lines.find((line) => line.event === "heartbeat" && line.ok === false);
  if (refused?.code !== "server_error") fail(`heartbeat ${JSON.stringify(refused)}`);
  if (events.includes("result")) fail("heartbeat failure logged a result");
  console.log(`ok  scenario 12 (heartbeat failure): exit 1, reason heartbeat_failure; ${events.join(" -> ")}`);
}

server.close();
