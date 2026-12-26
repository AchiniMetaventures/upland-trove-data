// Balloon event robot: runs a whole balloon event on GitHub, from one "On" in Achini Upland Lab to the end.
//
//   node scripts/balloons-event.js --data live-data --action start|stop|continue [--cities "Miami,Miami Beach"] [--ids "4,12"] [--parallel 10]
//
// Phases (written in balloons-event.json on the "live" branch, read by the Lab):
//   search   a full read of the cities every 10 minutes until balloons are found; stops after 3 hours without any.
//   measure  balloons found: one of them is looked at every 20 seconds (a tiny map rectangle). When it is gone, the others are
//            looked at too; when they are all gone, the rotation time is kept (seconds after the hour) and the city is read again.
//   hourly   every hour, 30 seconds after the rotation time, a full read publishes the new balloons (a second try 2 minutes
//            later when none is found).
//   stopped  after two rotations in a row without any balloon, after 50 hours, or when the Lab switches it off.
// Full reads are done by balloons-scan.js (signal mode): same zones, same 10 requests at a time, same stop at the first refusal.
// Steady mode (start with --until "2026-12-28T17:00:00Z"): for objects that do not all move at the same minute (Santa's sleigh).
//   the cities are read until that time (5 days at most), with no rotation measure and no stop on an empty list.
//   Santa's sleighs all move every 3 hours (02:00, 05:00... UTC): one full read 1 minute after every move. While the list has not
//   changed yet, the old one stays published and the cities are read again (2, then 10 minutes later, 40 minutes at most).
//   BALLOON_TURN_MIN=0 goes back to a read every 10 minutes.
// A GitHub job lives 6 hours at most: after about 5 h 30 the robot starts its own next run (action "continue") and ends;
// the new run takes over from balloons-event.json. A new start or a stop cancels the running robot (concurrency group).
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn, execSync } = require("child_process");

const API = process.env.UPLAND_API || "https://api.prod.upland.me";
const num = (name, def) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : def; };
const MIN = 60000;
const HOUR_MS = num("BALLOON_HOUR_MS", 60 * MIN);            // tests shorten the hour
const SEARCH_EVERY_MS = num("BALLOON_SEARCH_EVERY_MS", 10 * MIN);
const SEARCH_MAX_MS = num("BALLOON_SEARCH_MAX_MS", 3 * 60 * MIN);
const EVENT_MAX_MS = num("BALLOON_EVENT_MAX_MS", 50 * 60 * MIN);
const PROBE_EVERY_MS = num("BALLOON_PROBE_EVERY_MS", 20000);
const PROBE_GAP_MS = num("BALLOON_PROBE_GAP_MS", 400);         // between two looks when the other balloons are checked
const AFTER_ROTATION_MS = num("BALLOON_AFTER_ROTATION_MS", 30000);
const RETRY_MS = num("BALLOON_RETRY_MS", 2 * MIN);
const MEASURE_GIVE_UP_MS = num("BALLOON_MEASURE_GIVE_UP_MS", 75 * MIN); // no rotation seen this long: read the city again
const PROGRESS_EVERY_MS = num("BALLOON_PROGRESS_EVERY_MS", 20000);   // progress of a full read published at most this often
const RELAY_AFTER_MS = num("BALLOON_RELAY_AFTER_MS", 330 * MIN);
const RELAY_MIN_WAIT_MS = num("BALLOON_RELAY_MIN_WAIT_MS", 3 * MIN); // hand over only before a wait at least this long
const TURN_MS = process.env.BALLOON_TURN_MIN === "0" ? 0 : num("BALLOON_TURN_MS", 180 * MIN);   // steady mode: time between two moves
const TURN_OFFSET_MS = num("BALLOON_TURN_OFFSET_MS", 120 * MIN);  // a move at 02:00 UTC
const AFTER_TURN_MS = num("BALLOON_AFTER_TURN_MS", MIN);          // the read comes this long after the move
const EMPTY_STOP = 2;
const PROBE_DEG = 0.0008;
const LOG_KEEP = 80;
const IS_BALLOON = /balloon|blimp|airship|zeppelin|sleigh|santa/i;
const STATUS = "balloons-event.json";

function parseArgs(argv) {
  const o = { data: "live-data", action: "continue", cities: "", ids: "", parallel: 10, until: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data") o.data = argv[++i];
    else if (a === "--action") o.action = argv[++i];
    else if (a === "--cities") o.cities = argv[++i];
    else if (a === "--ids") o.ids = argv[++i];
    else if (a === "--until") o.until = argv[++i];
    else if (a === "--parallel") o.parallel = Number(argv[++i]) || 10;
  }
  return o;
}

const o = parseArgs(process.argv.slice(2));
const file = (n) => path.join(o.data, n);
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return fallback; } };
const writeJson = (f, v) => { fs.writeFileSync(f + ".tmp", JSON.stringify(v, null, 1) + "\n"); fs.renameSync(f + ".tmp", f); };
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const iso = (t) => new Date(t === undefined ? Date.now() : t).toISOString();
const jobStart = Date.now();

let S = null;   // the status, written to balloons-event.json
let handedOver = false;
function log(m) {
  S.log = (S.log || []).concat([{ t: iso(), m: String(m) }]).slice(-LOG_KEEP);
  console.log(iso() + "  " + m);
}
function saveStatus(publishNow) {
  S.updatedAt = iso();
  writeJson(file(STATUS), S);
  if (publishNow) publish();
}
function publish() {
  const cmd = process.env.BALLOON_PUBLISH;
  if (!cmd) return;
  try { execSync(cmd, { stdio: "inherit" }); } catch (e) { console.error("publish failed: " + e.message); }
}
function stop(reason) {
  Object.assign(S, { phase: "stopped", running: false, stoppedAt: iso(), stopReason: reason, nextAt: null, nextWhat: "" });
  log("Stopped: " + reason);
  saveStatus(true);
}

/* ---------- Upland: the full read (balloons-scan.js) and the tiny look ---------- */
function liveList() { return readJson(file("balloons-live.json"), null); }
function countOf(list) { return list && Array.isArray(list.cities) ? list.cities.reduce((n, c) => n + (Array.isArray(c.balloons) ? c.balloons.length : 0), 0) : 0; }

/** One full read of the cities, published by balloons-scan.js. Returns { ok, count } (ok false: Upland refused or paused it).
 * While it reads, its progress (zones, then property sheets) is kept in S.scan and published every PROGRESS_EVERY_MS,
 * so the Lab can show "zone 32 of 57". */
function fullRead(why, freshUntil) {
  const before = liveList();
  const minute = S.rotation ? Math.floor(S.rotation.sec / 60) : 11;
  const args = ["scripts/balloons-scan.js", "--data", o.data, "--boxes", "balloons.json", "--now", "--cities", S.cities.join(","), "--parallel", String(S.parallel || 10), "--minute", String(minute || 11),
    "--info", JSON.stringify({ why: String(why).slice(0, 60) })];
  if (S.ids && S.ids.length) args.push("--ids", S.ids.join(","));
  S.scan = { why: String(why).slice(0, 60), startedAt: iso(), part: "zones", done: 0, total: 0, found: 0 };
  saveStatus(true);
  let lastPub = Date.now(), buf = "";
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"], env: Object.assign({}, process.env, { BALLOON_PROGRESS: "1" }, freshUntil ? { BALLOON_FRESH_UNTIL: iso(freshUntil), BALLOON_PUBLISH: "" } : S.steady ? { BALLOON_FRESH_MIN: String(Math.ceil(SEARCH_EVERY_MS / MIN) + 2) } : {}) });
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const m = /^progress (zones|sheets) (\d+)\/(\d+) (\d+)/.exec(line);
        if (!m) { if (line.trim()) console.log(line); continue; }
        Object.assign(S.scan, { part: m[1], done: +m[2], total: +m[3], found: +m[4] });
        if (Date.now() - lastPub >= PROGRESS_EVERY_MS) { lastPub = Date.now(); saveStatus(true); }
      }
    });
    child.on("close", (code) => {
      if (buf.trim()) console.log(buf.trim());
      S.scan = null;
      const after = liveList();
      const fresh = after && after.scannedAt && (!before || after.scannedAt !== before.scannedAt);
      if (code !== 0 || !fresh) resolve({ ok: false, count: 0 });
      else resolve({ ok: true, count: countOf(after), complete: after.complete !== false });
    });
    child.on("error", () => { S.scan = null; resolve({ ok: false, count: 0 }); });
  });
}
/** Time until which Upland asked us to wait (balloons-scan.js wrote it after a refusal). */
function pausedUntil() { const st = readJson(file("state.json"), {}); return Number(st.backoffUntil) || 0; }

/** Balloons with a position (from the last full read), the first one being the one we watch. */
function watchList() {
  const st = readJson(file("state.json"), {});
  const b = st.balloons || {};
  return Object.keys(b).filter((id) => Number.isFinite(b[id].lat) && Number.isFinite(b[id].lng)).map((id) => ({ id, lat: b[id].lat, lng: b[id].lng }));
}
/** The tiny look: true = the balloon is still above its property, null = Upland did not answer properly. */
async function stillThere(b) {
  const box = [b.lat - PROBE_DEG, b.lat + PROBE_DEG, b.lng - PROBE_DEG, b.lng + PROBE_DEG];
  const url = API + "/api/map?north=" + box[1] + "&south=" + box[0] + "&east=" + box[3] + "&west=" + box[2] + "&marker=true";
  let res;
  try { res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30000) }); } catch (e) { return null; }
  if (res.status !== 200) return null;
  let data; try { data = await res.json(); } catch (e) { return null; }
  const props = Array.isArray(data) ? data : (data && Array.isArray(data.properties) ? data.properties : null);
  if (!props) return null;
  return props.some((p) => String(p && p.prop_id) === b.id && Array.isArray(p.models) && p.models.some((m) => m && m.modelType === "floating" && IS_BALLOON.test(String(m.model))));
}

/* ---------- time ---------- */
const secOfHour = (t) => Math.floor((t % HOUR_MS) / 1000);
/** The next rotation (after t) at the kept number of seconds after the hour. */
function nextRotation(t) { const base = Math.floor(t / HOUR_MS) * HOUR_MS + S.rotation.sec * 1000; return base > t ? base : base + HOUR_MS; }

/** Waits until t. Hands over to a new run when this one is old and the wait is long enough. Returns false when it handed over. */
async function waitUntil(t) {
  for (;;) {
    const now = Date.now();
    if (now >= t) return true;
    if (now - jobStart > RELAY_AFTER_MS && t - now > RELAY_MIN_WAIT_MS) { await relay(); return false; }
    await sleep(Math.min(t - now, MIN));
  }
}
async function relay() {
  handedOver = true;
  log("Hand over to a new GitHub run (a run lives 6 hours at most)");
  saveStatus(true);
  const repo = process.env.GITHUB_REPOSITORY, token = process.env.GITHUB_TOKEN;
  if (!repo || !token) { console.log("no GitHub token here: no hand over (test run)"); return; }
  try {
    const res = await fetch("https://api.github.com/repos/" + repo + "/actions/workflows/balloons-event.yml/dispatches", {
      method: "POST", headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
      body: JSON.stringify({ ref: process.env.GITHUB_REF_NAME || "main", inputs: { action: "continue" } })
    });
    if (res.status !== 204) { log("The hand over was refused by GitHub (HTTP " + res.status + "): switch the event off and on again"); saveStatus(true); }
  } catch (e) { log("The hand over did not reach GitHub: switch the event off and on again"); saveStatus(true); }
}

/* ---------- phases ---------- */
function setNext(t, what) { S.nextAt = t ? iso(t) : null; S.nextWhat = what || ""; S.nextFrom = t ? iso() : null; }   // nextFrom: start of the wait, for the bar of the Lab
const tooLate = () => Date.now() >= Date.parse(S.endAt);

async function afterRefusal() {
  const until = Math.max(pausedUntil(), Date.now() + 3 * MIN);
  log("Upland refused or did not answer: waiting " + Math.max(1, Math.round((until - Date.now()) / MIN)) + " min");
  setNext(until, "Paused after a refusal of Upland");
  saveStatus(true);
  return waitUntil(until);
}

/* steady mode with a known rhythm: one read 1 minute after every move */
const lastTurn = (t) => Math.floor((t - TURN_OFFSET_MS) / TURN_MS) * TURN_MS + TURN_OFFSET_MS;
const idsOf = (list) => (list && list.cities || []).flatMap((c) => (c.balloons || []).map((b) => String(b.propId))).sort().join();
async function phaseTurns() {
  let tries = 0, again = 0;
  for (;;) {
    if (tooLate()) { stop("end of the event"); return; }
    const last = Date.parse(S.lastScanAt || 0) || 0, turn = lastTurn(Date.now());
    let due = again || (last < turn + AFTER_TURN_MS ? Math.max(Date.now(), turn + AFTER_TURN_MS) : turn + TURN_MS + AFTER_TURN_MS);
    const end = Date.parse(S.endAt);
    if (due >= end) { setNext(end, "End of the event"); saveStatus(true); if (await waitUntil(end)) stop("end of the event"); return; }
    setNext(due, again ? "Next try: the sleighs had not moved yet" : "Full scan, 1 min after the move");
    saveStatus(true);
    if (!(await waitUntil(due))) return;
    const before = liveList(), move = lastTurn(Date.now());
    S.scans = (S.scans || 0) + 1;
    const r = await fullRead("after the move", move + TURN_MS);
    if (!r.ok) { if (!(await afterRefusal())) return; again = Date.now(); continue; }
    const waited = Date.now() - move;
    const same = !r.count || (before && Date.parse(before.scannedAt) < move && idsOf(before) === idsOf(liveList()));
    if (same && waited < 40 * TURN_MS / 180) {   // not moved yet: the old list keeps its old time, so players see that a new one is due
      if (before) writeJson(file("balloons-live.json"), before);
      again = Date.now() + (++tries < 5 ? 2 : 10) * TURN_MS / 180;
      log("Scan " + S.scans + ": " + (r.count ? "the sleighs have not moved yet" : "no sleigh") + ", trying again");
      saveStatus(true);
      continue;
    }
    tries = 0; again = 0;
    S.lastScanAt = iso(); S.lastCount = r.count;
    if (r.count > 0 && !S.firstFoundAt) S.firstFoundAt = iso();
    log("Scan " + S.scans + ": " + r.count + " found, " + (same ? "same places as before" : "list published"));
    saveStatus(true);
  }
}

async function phaseSearch() {
  if (S.steady && TURN_MS) return phaseTurns();
  for (;;) {
    if (tooLate()) { stop(S.steady ? "end of the event" : "50 hours reached"); return; }
    const last = Date.parse(S.lastScanAt || 0) || 0;
    const due = last ? last + SEARCH_EVERY_MS : Date.now();
    if (Date.parse(S.searchUntil) < due) {
      if (!S.steady) { stop("no balloon found in 3 hours"); return; }
      setNext(Date.parse(S.endAt), "End of the event"); saveStatus(true);
      if (await waitUntil(Date.parse(S.endAt))) stop("end of the event");
      return;
    }
    setNext(due, "Full scan of the city");
    saveStatus(true);
    if (!(await waitUntil(due))) return;
    S.scans = (S.scans || 0) + 1;
    const r = await fullRead("search");
    if (!r.ok) { if (!(await afterRefusal())) return; continue; }
    S.lastScanAt = iso(); S.lastCount = r.count;
    if (S.steady) {
      if (r.count > 0 && !S.firstFoundAt) S.firstFoundAt = iso();
      log("Scan " + S.scans + ": " + r.count + " found, list published");
      saveStatus(true);
      continue;
    }
    if (r.count > 0) {
      S.firstFoundAt = iso(); S.phase = "measure"; S.measureSince = iso();
      log(r.count + " balloons found (scan " + S.scans + "), list published for Trove Toolbox");
      saveStatus(true);
      return;
    }
    log("Scan " + S.scans + ": no balloon yet");
  }
}

async function phaseMeasure() {
  let watch = watchList();
  if (!watch.length) {   // no position known (should not happen): read the city again
    const r = await fullRead("no position to watch"); if (!r.ok) { await afterRefusal(); return; }
    S.lastScanAt = iso(); S.lastCount = r.count; watch = watchList();
    if (!watch.length) { S.phase = "search"; log("The balloons are gone before they could be watched: searching again"); saveStatus(true); return; }
  }
  let k = 0;
  log("Watching 1 balloon every " + Math.round(PROBE_EVERY_MS / 1000) + " s to find the rotation time (" + watch.length + " balloons known)");
  setNext(null, "Looking at one balloon every " + Math.round(PROBE_EVERY_MS / 1000) + " s");
  S.watching = watch[0].id;
  saveStatus(true);
  let nextLook = Date.now(), noAnswer = 0;
  for (;;) {
    if (tooLate()) { stop("50 hours reached"); return; }
    if (Date.now() - Date.parse(S.measureSince) > MEASURE_GIVE_UP_MS) {
      log("No rotation seen for a long time: reading the city again");
      const r = await fullRead("no rotation seen"); if (!r.ok) { if (!(await afterRefusal())) return; continue; }
      S.lastScanAt = iso(); S.lastCount = r.count; S.measureSince = iso(); watch = watchList(); k = 0;
      if (!watch.length) { S.phase = "search"; saveStatus(true); return; }
      saveStatus(true);
    }
    if (!(await waitUntil(nextLook))) return;
    nextLook = Date.now() + PROBE_EVERY_MS;
    const b = watch[k % watch.length];
    const there = await stillThere(b);
    if (there === null) { if (++noAnswer >= 5) { noAnswer = 0; if (!(await afterRefusal())) return; } continue; }
    noAnswer = 0;
    if (there) continue;   // still there
    const missAt = Date.now();
    // gone: are the others gone as well?
    let gone = 1, seen = 0;
    for (const x of watch) {
      if (x.id === b.id) continue;
      await sleep(PROBE_GAP_MS);
      const t = await stillThere(x);
      if (t === false) gone++; else if (t === true) seen++;
    }
    if (seen > 0) {
      log("Balloon " + b.id + " is gone but " + seen + " others are still there: not a rotation, watching another one");
      k++; S.watching = watch[k % watch.length].id; saveStatus(true);
      continue;
    }
    S.rotation = { sec: secOfHour(missAt), measuredAt: iso(missAt), gone };
    S.rotations = 1; S.emptyInRow = 0; S.phase = "hourly"; S.watching = null;
    const mm = String(Math.floor(S.rotation.sec / 60)).padStart(2, "0"), ss = String(S.rotation.sec % 60).padStart(2, "0");
    log("Rotation seen (all " + gone + " balloons gone): the balloons move every hour at minute " + mm + " (:" + mm + ":" + ss + ")");
    saveStatus(true);
    await sleep(Math.max(0, missAt + AFTER_ROTATION_MS - Date.now()));
    const r = await fullRead("rotation measured");
    if (r.ok) { S.lastScanAt = iso(); S.lastCount = r.count; log("New list published: " + r.count + " balloons"); }
    saveStatus(true);
    return;
  }
}

async function phaseHourly() {
  for (;;) {
    if (tooLate()) { stop("50 hours reached"); return; }
    const rot = nextRotation(Date.now() - AFTER_ROTATION_MS);
    const at = rot + AFTER_ROTATION_MS;
    if (at >= Date.parse(S.endAt)) { setNext(Date.parse(S.endAt), "End of the event (50 hours)"); saveStatus(true); if (!(await waitUntil(Date.parse(S.endAt)))) return; stop("50 hours reached"); return; }
    S.nextRotationAt = iso(rot);
    setNext(at, "Full scan after the rotation");
    saveStatus(true);
    if (!(await waitUntil(at))) return;
    let r = await fullRead("hourly");
    if (!r.ok) { if (!(await afterRefusal())) return; r = await fullRead("hourly, after a pause"); }
    if (r.ok && r.count === 0) {
      log("No balloon right after the rotation: second try in " + Math.round(RETRY_MS / 60000) + " min");
      setNext(Date.now() + RETRY_MS, "Second scan"); saveStatus(true);
      if (!(await waitUntil(Date.now() + RETRY_MS))) return;
      r = await fullRead("hourly, second try");
    }
    S.rotations = (S.rotations || 0) + 1;
    if (r.ok) { S.lastScanAt = iso(); S.lastCount = r.count; }
    if (r.ok && r.count > 0) { S.emptyInRow = 0; log("Rotation " + S.rotations + ": " + r.count + " balloons, list published"); }
    else if (r.ok) { S.emptyInRow = (S.emptyInRow || 0) + 1; log("Rotation " + S.rotations + ": no balloon (" + S.emptyInRow + " in a row)"); }
    else log("Rotation " + S.rotations + ": the city could not be read (Upland refused)");
    saveStatus(true);
    if (S.emptyInRow >= EMPTY_STOP) { stop("two rotations in a row without any balloon"); return; }
  }
}

async function main() {
  fs.mkdirSync(o.data, { recursive: true });
  S = readJson(file(STATUS), null);
  if (o.action === "stop") {
    if (!S) S = { schemaVersion: 1, cities: [], log: [] };
    if (S.phase !== "stopped") stop("switched off in the Lab"); else saveStatus(true);
    return;
  }
  if (o.action === "start") {
    const cities = String(o.cities || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 5);
    if (!cities.length || cities.some((n) => n.length > 40 || /[^\p{L}\p{N} .'\-]/u.test(n))) throw new Error("start: no usable city");
    const ids = String(o.ids || "").split(",").map((s) => s.trim()).filter((s) => /^\d{1,6}$/.test(s));
    const now = Date.now();
    S = { schemaVersion: 1, phase: "search", running: true, cities, ids: ids.length === cities.length ? ids : [], parallel: Math.max(1, Math.min(10, o.parallel || 10)),
      startedAt: iso(now), searchUntil: iso(now + SEARCH_MAX_MS), endAt: iso(now + EVENT_MAX_MS), firstFoundAt: null, rotation: null, rotations: 0, emptyInRow: 0,
      scans: 0, lastScanAt: null, lastCount: 0, nextAt: null, nextWhat: "", nextRotationAt: null, stoppedAt: null, stopReason: "", log: [] };
    const until = Math.min(Date.parse(o.until) || 0, now + 120 * 60 * MIN);
    if (until > now) Object.assign(S, { steady: true, searchUntil: iso(until), endAt: iso(until) });
    log("Switched on for " + cities.join(" + ") + (S.steady ? (TURN_MS ? ", 1 min after every move until " : ", every " + Math.round(SEARCH_EVERY_MS / MIN) + " min until ") + S.endAt : ""));
    saveStatus(true);
  } else if (!S || S.phase === "stopped" || !S.running) { console.log("nothing running: nothing to do"); return; }
  else { log("New GitHub run takes over (" + S.phase + ")"); saveStatus(true); }

  // what the Lab needs to draw its bars
  Object.assign(S, { measureMaxMin: Math.round(MEASURE_GIVE_UP_MS / MIN), probeEverySec: Math.round(PROBE_EVERY_MS / 1000), scan: null });
  while (!handedOver && S.running && S.phase !== "stopped") {
    if (S.phase === "search") await phaseSearch();
    else if (S.phase === "measure") await phaseMeasure();
    else if (S.phase === "hourly") await phaseHourly();
    else break;
  }
}

main().catch((e) => { console.error("event robot failed: " + (e && e.stack || e)); try { if (S) { log("The robot failed: " + (e && e.message || e)); saveStatus(true); } } catch (e2) { /* nothing */ } process.exit(1); });
