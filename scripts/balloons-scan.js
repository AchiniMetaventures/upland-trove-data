// Balloon reader: finds the hot air balloons hovering over Upland properties and writes a small public list.
// Reads only public data (the map and property sheets), no login. Three requests at a time at most, stops at the first refusal.
//
//   node scripts/balloons-scan.js [--data DIR] [--boxes FILE] [--zones-file FILE] [--force-full]
//   test run with another kind of asset:  --test-type car --max-zones 2 --max-sheets 3 --out balloons-test.json --state state-test.json
//
// What one run does:
//   - no balloon known: reads every zone, but only when the last full read is older than EMPTY_EVERY_MIN minutes;
//   - balloons known: reads only the lightest zone that holds one; a change there, or an old full read, starts a full read;
//   - a full read lists the balloons of every zone, then reads the property sheet of each new balloon (real city, address);
//   - a refusal (429, 403, 503, a page that is not JSON) stops everything and pauses the next runs.
//
// Signal mode (--now --cities "A,B" [--zones JSON] [--parallel N] [--minute M]): a watcher (Achini Lab) saw the balloons move and asks for
// one full read right now. Zones come with the signal, or (usual case) from the shared zone file zones.json by city code or name,
// or from the older city list balloons.json; the list is published and the run ends.
//
// Zones: zones.json holds the map rectangles of every Upland city (built once from the neighborhood outlines, see export_zones.js).
// balloons.json keeps its hand-checked rectangles for Istanbul, Miami and Miami Beach and goes first when a city is in both files.
//
// Event mode (--cycle): the balloons all move at the same minute of every hour (minute 11). control.json (set on GitHub: on/off and the
// city) says what to watch. A run waits without asking Upland anything, looks at the lightest zone once a minute around that minute,
// and as soon as the balloons have moved reads the whole city once and publishes.
"use strict";

const fs = require("fs");
const path = require("path");

const API = process.env.UPLAND_API || "https://api.prod.upland.me";
let PARALLEL = Number(process.env.BALLOON_PARALLEL) || 10;
const GAP_MS = Number(process.env.BALLOON_GAP_MS) || 300;
const FULL_EVERY_MIN = 60;       // balloons known: a full read at least this often
const EMPTY_EVERY_MIN = 120;     // no balloon known: a full read this often
const BACKOFF_MIN = 15;          // pause after a refusal (or what Retry-After says, if longer)
const FRESH_KNOWN_MIN = 90;      // balloons known: the file counts as fresh this long after a check
const FRESH_EMPTY_MIN = 150;     // no balloon known: this long after a full read
const OBSERVATION_LINES = 4000;
const WINDOW_MIN = Number(process.env.BALLOON_WINDOW_MIN) || 21;   // event mode: look until this many minutes after the change minute
const LEAD_S = process.env.BALLOON_LEAD_S === undefined ? 60 : Number(process.env.BALLOON_LEAD_S); // start looking this long before it
const POLL_MS = Number(process.env.BALLOON_POLL_MS) || 60000;      // event mode: one light look per minute
const MAX_WAIT_MIN = Number(process.env.BALLOON_MAX_WAIT_MIN) || 30; // never sit and wait longer than this (the next run takes over)
const PROBE_FAST_MS = Number(process.env.BALLOON_PROBE_FAST_MS) || 5000;   // watching one balloon: a look every 5 s for the first minutes
const PROBE_SLOW_MS = Number(process.env.BALLOON_PROBE_SLOW_MS) || 30000; // then every 30 s until the window closes
const PROBE_FAST_MIN = Number(process.env.BALLOON_PROBE_FAST_MIN) || 4;   // minutes after the change minute that stay fast
const PROBE_DEG = 0.0008;        // half side of the tiny rectangle around the watched balloon (about 90 m)
const DEFAULT_MINUTE = Number(process.env.BALLOON_CHANGE_MINUTE) || 11;
// floating objects kept: hot air balloons, and Santa's sleigh (Christmas 2026 event)
const IS_BALLOON = /balloon|blimp|airship|zeppelin|sleigh|santa/i;
// The sleigh is published under this name so that Trove Toolbox, without any update, shows "Santa sleigh"
const publicModel = (m) => (/sleigh|santa/i.test(m) ? "3d-models/floating/santa_sleigh/sleigh.gltf" : m);

function parseArgs(argv) {
  const o = { data: "live-data", boxes: "balloons.json", zonesFile: "zones.json", out: "balloons-live.json", state: "state.json", forceFull: false, cycle: false, now: false, cities: "", ids: "", zones: "", info: "", parallel: 0, minute: 0, testType: "", maxZones: 0, maxSheets: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force-full") o.forceFull = true;
    else if (a === "--cycle") o.cycle = true;
    else if (a === "--now") o.now = true;
    else if (a === "--cities") o.cities = argv[++i];
    else if (a === "--ids") o.ids = argv[++i];
    else if (a === "--zones") o.zones = argv[++i];
    else if (a === "--info") o.info = argv[++i];
    else if (a === "--parallel") o.parallel = Number(argv[++i]) || 0;
    else if (a === "--minute") o.minute = Number(argv[++i]) || 0;
    else if (a === "--data") o.data = argv[++i];
    else if (a === "--boxes") o.boxes = argv[++i];
    else if (a === "--zones-file") o.zonesFile = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--state") o.state = argv[++i];
    else if (a === "--test-type") o.testType = argv[++i];
    else if (a === "--max-zones") o.maxZones = Number(argv[++i]) || 0;
    else if (a === "--max-sheets") o.maxSheets = Number(argv[++i]) || 0;
  }
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return fallback; } };
const writeJson = (file, value) => { fs.writeFileSync(file + ".tmp", JSON.stringify(value, null, 1) + "\n"); fs.renameSync(file + ".tmp", file); };

class Refusal extends Error {
  constructor(message, status, retryAfter) { super(message); this.refusal = true; this.status = status; this.retryAfter = Number(retryAfter) || 0; }
}

/** One GET, one attempt. Anything but a JSON 200 is a refusal: the run stops. */
async function get(urlPath) {
  let response;
  const t0 = Date.now();
  try { response = await fetch(API + urlPath, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(60000) }); }
  catch (e) { throw new Refusal("could not reach Upland (" + ((e && e.cause && (e.cause.code || e.cause.message)) || (e && (e.name || e.message)) || "error") + " after " + (Date.now() - t0) + " ms)", 0, 0); }
  if (response.status !== 200) throw new Refusal("HTTP " + response.status, response.status, response.headers.get("retry-after"));
  let text;
  try { text = await response.text(); } catch (e) { throw new Refusal("answer cut off (" + ((e && (e.name || e.message)) || "error") + " after " + (Date.now() - t0) + " ms)", 0, 0); }
  try { return { data: JSON.parse(text), bytes: Buffer.byteLength(text) }; }
  catch (e) { throw new Refusal("answer is not JSON", 200, 0); }
}

/** Rolling pool: `limit` at a time, GAP_MS between two starts. After the first failure nothing new starts, started ones finish and are kept. */
// BALLOON_PROGRESS=1 (set by balloons-event.js): one "progress zones|sheets done/total balloons" line per zone and per sheet
const SHOW_PROGRESS = process.env.BALLOON_PROGRESS === "1";
async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0, failure = null, lastStart = 0;
  async function lane() {
    while (!failure) {
      const index = next++;
      if (index >= items.length) return;
      const wait = lastStart + GAP_MS - Date.now();
      lastStart = Math.max(Date.now(), lastStart + GAP_MS);
      if (wait > 0) await sleep(wait);
      if (failure) { next = items.length; return; }
      try { results[index] = await worker(items[index], index); }
      catch (e) { if (!failure) failure = e; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return { results, failure };
}

const zoneKey = (b) => b.join(",");
const mapPath = (b) => "/api/map?north=" + b[1] + "&south=" + b[0] + "&east=" + b[3] + "&west=" + b[2] + "&marker=true";

function balloonsOf(list, testType) {
  const out = [];
  const props = Array.isArray(list) ? list : (list && Array.isArray(list.properties) ? list.properties : null);
  if (!props) throw new Refusal("map answer is not a property list", 200, 0);
  for (const prop of props) {
    for (const m of Array.isArray(prop && prop.models) ? prop.models : []) {
      if (!m) continue;
      const hit = testType ? m.modelType === testType : (m.modelType === "floating" && IS_BALLOON.test(String(m.model)));
      if (hit) {
        const lat = Number(Number.isFinite(Number(m.lat)) && m.lat !== null ? m.lat : prop.centerlat), lng = Number(Number.isFinite(Number(m.lng)) && m.lng !== null ? m.lng : prop.centerlng);
        out.push({ propId: String(prop.prop_id), model: String(m.model || (m.lods && m.lods[0] && m.lods[0].modelUrl) || ""), lat: Number.isFinite(lat) ? lat : null, lng: Number.isFinite(lng) ? lng : null });
        break;
      }
    }
  }
  return out;
}

function canonicalCity(name, known) {
  const n = String(name || "").trim();
  const hit = known.find((k) => k.toLowerCase() === n.toLowerCase());
  return hit || n.toLowerCase().replace(/(^|\s)\S/g, (m) => m.toUpperCase());
}

function trimObservations(file) {
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (lines.length > OBSERVATION_LINES) fs.writeFileSync(file, lines.slice(-OBSERVATION_LINES).join("\n") + "\n");
  } catch (e) { /* none yet */ }
}

const { execSync } = require("child_process");

async function main() {
  const o = parseArgs(process.argv.slice(2));
  fs.mkdirSync(o.data, { recursive: true });
  const file = (n) => path.join(o.data, n);
  const iso = () => new Date().toISOString();
  const cfg = readJson(o.boxes, null);
  if (!cfg || !Array.isArray(cfg.cities)) throw new Error("no city list in " + o.boxes);
  // every city we know zones for: the hand-checked list first, then the shared zone file (every Upland city)
  const zf = readJson(o.zonesFile, null);
  // zones.json (the same tiles as Achini Upland Lab, known to work everywhere) is the reference; balloons.json only adds a city it does not hold
  const cityTable = [];
  if (zf && Array.isArray(zf.cities)) for (const c of zf.cities) if (c && Array.isArray(c.boxes)) cityTable.push({ id: String(c.id || ""), name: String(c.name), boxes: c.boxes });
  for (const c of cfg.cities) if (!cityTable.some((k) => k.name.toLowerCase() === String(c.name).toLowerCase())) cityTable.push({ id: c.id !== undefined ? String(c.id) : "", name: c.name, boxes: c.boxes });
  const cityNames = cityTable.map((c) => c.name);
  const okBox = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[1] && b[2] < b[3] && b[1] - b[0] <= 0.0701 && b[3] - b[2] <= 0.0701 && Math.abs(b[0]) <= 90 && Math.abs(b[1]) <= 90 && Math.abs(b[2]) <= 180 && Math.abs(b[3]) <= 180;
  const idListIn = String(o.ids || "").split(",").map((x) => x.trim());
  /** The zones of a city asked by the watcher: by name, else by its Upland city code. */
  const findCity = (name, i) => cityTable.find((k) => k.name.toLowerCase() === name.toLowerCase()) || (/^\d{1,6}$/.test(idListIn[i] || "") ? cityTable.find((k) => k.id === idListIn[i]) : null);

  // event mode: what to watch comes from control.json (on/off and the cities), written from GitHub
  const control = o.cycle ? readJson(file("control.json"), { on: false }) : null;
  let active = cfg.cities.map((c) => c.name);   // plain run: the hand-checked cities only
  let nowZones = null;
  if (o.parallel) PARALLEL = Math.max(1, Math.min(10, Math.round(o.parallel)));
  if (o.now) {
    active = String(o.cities || "").split(",").map((n) => n.trim()).filter(Boolean).slice(0, 5);
    if (!active.length || active.some((n) => n.length > 40 || /[^\p{L}\p{N} .'\-]/u.test(n))) throw new Error("signal: no usable city");
    if (o.zones) {
      let list;
      try { list = JSON.parse(o.zones); } catch (e) { throw new Error("signal: zones are not JSON"); }
      if (!Array.isArray(list) || !list.length || list.length > 1500 || !list.every(okBox)) throw new Error("signal: zones refused (at most 1500 rectangles of 0.07 degree)");
      nowZones = list;
    } else if (!active.every((n, i) => findCity(n, i))) throw new Error("signal: unknown city and no zones sent");
  } else if (o.cycle) {
    if (!control || control.on !== true) { console.log("switched off: nothing asked"); return; }
    active = (Array.isArray(control.cities) ? control.cities : []).filter((n) => cityNames.includes(n));
    if (!active.length) { console.log("control.json names no known city: nothing asked"); return; }
  }
  let zones = [];
  if (nowZones) for (const b of nowZones) zones.push({ city: active[0], box: b, key: zoneKey(b) });
  else if (o.now) {
    const seen = new Set();
    active.forEach((n, i) => { const c = findCity(n, i); for (const b of c.boxes) if (okBox(b) && !seen.has(zoneKey(b))) { seen.add(zoneKey(b)); zones.push({ city: c.name, box: b, key: zoneKey(b) }); } });
  } else for (const c of cityTable) if (active.includes(c.name)) for (const b of c.boxes) zones.push({ city: c.name, box: b, key: zoneKey(b) });
  if (o.maxZones) zones = zones.slice(0, o.maxZones);

  const state = Object.assign({ version: 1, lastFull: 0, lastCheck: 0, backoffUntil: 0, active: "", balloons: {}, zoneBytes: {}, zoneBalloons: {}, sheets: {} }, readJson(file(o.state), {}));
  const obsFile = file(o.testType ? "observations-test.jsonl" : "observations.jsonl");
  const observe = (entry) => { fs.appendFileSync(obsFile, JSON.stringify(Object.assign({ t: iso() }, entry)) + "\n"); trimObservations(obsFile); };
  const save = () => writeJson(file(o.state), state);
  const minute = o.minute >= 1 && o.minute < 60 ? o.minute : (o.cycle && Number.isFinite(Number(control.minute)) && control.minute >= 0 && control.minute < 60 ? Number(control.minute) : DEFAULT_MINUTE);
  const slots = (t) => { const d = new Date(t); d.setUTCMinutes(minute, 0, 0); const s = d.getTime(); const last = s <= t ? s : s - 3600000; return { last, next: last + 3600000 }; };
  const publish = () => { const cmd = process.env.BALLOON_PUBLISH; if (!cmd) return; try { execSync(cmd, { stdio: "inherit" }); } catch (e) { console.error("publish failed: " + e.message); } };
  const freshMin = Number(process.env.BALLOON_FRESH_MIN) || 0;   // the caller reads again after this many minutes
  const freshAt = Date.parse(process.env.BALLOON_FRESH_UNTIL || "") || 0;   // the caller knows when the balloons move next
  const freshUntil = (size) => new Date(freshAt > Date.now() ? freshAt : freshMin ? Date.now() + freshMin * 60000 : o.cycle || o.now ? slots(Date.now()).next : Date.now() + (size ? FRESH_KNOWN_MIN : FRESH_EMPTY_MIN) * 60000).toISOString();

  // a signal from the watcher goes ahead of a pause caused only by a missing answer, never of a refusal by Upland
  if (state.backoffUntil > Date.now() && !(o.now && state.backoffNetwork)) { console.log("paused until " + new Date(state.backoffUntil).toISOString() + ": nothing asked"); return; }

  /** One light look: the lightest zone that holds a known balloon. Returns true when its balloons changed. */
  async function lightLook() {
    const held = zones.filter((z) => (state.zoneBalloons[z.key] || []).length);
    held.sort((a, z) => (state.zoneBytes[a.key] || 1e12) - (state.zoneBytes[z.key] || 1e12));
    if (!held.length) return true;
    const z = held[0];
    const { data, bytes } = await get(mapPath(z.box));
    state.zoneBytes[z.key] = bytes;
    const now1 = balloonsOf(data, o.testType).map((b) => b.propId).sort();
    const before = (state.zoneBalloons[z.key] || []).slice().sort();
    state.lastCheck = Date.now();
    if (JSON.stringify(now1) === JSON.stringify(before)) {
      const live = readJson(file(o.out), null);
      if (live) { live.checkedAt = iso(); live.freshUntil = freshUntil(true); writeJson(file(o.out), live); }
      console.log("look: zone " + z.key + " unchanged (" + now1.length + " balloons)");
      return false;
    }
    observe({ mode: "check", zone: z.key, changed: true, before, ids: now1, minuteOfHour: new Date().getUTCMinutes() });
    console.log("look: zone " + z.key + " changed");
    return true;
  }

  /** Reads every zone, then the sheet of each new balloon, and writes the public list. */
  async function fullRead() {
    const found = new Map(); // propId -> { model, zone }
    let zonesDone = 0, sheetsDone = 0;
    const zoneBalloons = {}, zoneBytes = {};
    const { failure } = await pool(zones, PARALLEL, async (z) => {
      let { data, bytes } = await get(mapPath(z.box));
      let list = balloonsOf(data, o.testType);
      // Upland answers a zone it finds too dense with an empty list and no error: an empty zone is read again in 4 parts, once
      const propsIn = (d) => (Array.isArray(d) ? d.length : (d && Array.isArray(d.properties) ? d.properties.length : 0));
      if (!propsIn(data) && !o.testType) {
        const [s, n, w, e] = z.box, ms = (s + n) / 2, mw = (w + e) / 2, r5 = (x) => Math.round(x * 1e5) / 1e5;
        let total = 0;
        for (const q of [[s, ms, w, mw], [s, ms, mw, e], [ms, n, w, mw], [ms, n, mw, e]].map((b) => b.map(r5))) {
          await sleep(GAP_MS);
          const r = await get(mapPath(q));
          bytes += r.bytes; total += propsIn(r.data);
          list = list.concat(balloonsOf(r.data, o.testType));
        }
        if (total) console.log("zone " + z.key + " answered empty but holds " + total + " properties when cut in 4: too dense for one request");
      }
      zoneBytes[z.key] = bytes;
      zoneBalloons[z.key] = list.map((b) => b.propId);
      if (SHOW_PROGRESS) console.log("progress zones " + (++zonesDone) + "/" + zones.length + " " + found.size);
      for (const b of list) if (!found.has(b.propId)) found.set(b.propId, { model: b.model, zone: z.key, boxCity: z.city, lat: b.lat, lng: b.lng });
    });
    if (failure) throw failure;
    Object.assign(state.zoneBytes, zoneBytes);
    state.zoneBalloons = zoneBalloons;

    // property sheets: only for balloons not read before (an address and its city never change)
    const need = [...found.keys()].filter((id) => !state.sheets[id]);
    const limited = o.maxSheets ? need.slice(0, o.maxSheets) : need;
    const sheetsNoCity = {};
    const sheetRun = await pool(limited, PARALLEL, async (id) => {
      const { data } = await get("/api/properties/" + encodeURIComponent(id));
      const c = data && (data.city && typeof data.city === "object" ? data.city.name : data.city) || (data && data.city_name) || "";
      const cid = data && data.city && typeof data.city === "object" ? String(data.city.id || "") : "";
      const sheet = { a: String((data && data.full_address) || "").trim(), c: typeof c === "string" ? c.trim() : "", i: /^\d{1,6}$/.test(cid) ? cid : "" };
      if (sheet.c) state.sheets[id] = sheet; else sheetsNoCity[id] = sheet; // no city: asked again at the next full read
      if (SHOW_PROGRESS) console.log("progress sheets " + (++sheetsDone) + "/" + limited.length + " " + found.size);
    });
    const sheetFailure = sheetRun.failure;

    // the list: each balloon under its real city (every city of the watched group is listed, even when empty)
    const idList = String(o.ids || "").split(",").map((x) => x.trim());
    const cityIds = new Map();
    active.forEach((n, i) => { if (/^\d{1,6}$/.test(idList[i] || "")) cityIds.set(n, idList[i]); });
    for (const c of cityTable) if (/^\d{1,6}$/.test(c.id) && !cityIds.has(c.name)) cityIds.set(c.name, c.id);
    const byCity = new Map(active.map((n) => [n, []]));
    for (const [id, f] of found) {
      const sheet = state.sheets[id] || sheetsNoCity[id];
      const city = canonicalCity((sheet && sheet.c) || f.boxCity, cityNames.concat(active));
      if (!byCity.has(city)) byCity.set(city, []);
      byCity.get(city).push({ propId: id, model: publicModel(f.model), address: (sheet && sheet.a) || "" });
      if (sheet && sheet.i && !cityIds.has(city)) cityIds.set(city, sheet.i);
    }
    const out = { schemaVersion: 1, scannedAt: iso(), checkedAt: iso(), freshUntil: freshUntil(found.size), complete: !sheetFailure, zones: zones.map((z) => z.box.map((v) => Math.round(v * 1e5) / 1e5)), cities: [...byCity].map(([name, balloons]) => ({ id: cityIds.get(name) || null, name, balloons: balloons.sort((a, z) => a.model.localeCompare(z.model) || a.propId.localeCompare(z.propId)) })) };
    writeJson(file(o.out), out);
    state.balloons = Object.fromEntries([...found].map(([id, f]) => [id, { zone: f.zone, lat: f.lat, lng: f.lng }]));
    state.probeOk = null; // checked again after this read
    state.lastFull = sheetFailure ? 0 : Date.now(); // incomplete: the next run reads everything again (known sheets are not asked twice)
    state.lastCheck = Date.now();
    const ids = Object.keys(state.sheets);
    if (ids.length > 600) for (const id of ids.slice(0, ids.length - 600)) delete state.sheets[id];
    observe({ mode: "full", count: found.size, zones: zones.length, bytes: Object.values(zoneBytes).reduce((a, b) => a + b, 0), minuteOfHour: new Date().getUTCMinutes(), balloons: [...found].map(([id, f]) => ({ id, zone: f.zone })) });
    save();
    console.log("full read: " + found.size + " balloons in " + zones.length + " zones" + (sheetFailure ? " (property sheets incomplete: " + sheetFailure.message + ")" : ""));
    if (sheetFailure) throw sheetFailure;
  }

  /** The tiny look: a rectangle of about 180 m around one balloon. true = the balloon is still there. */
  async function probeLook() {
    const id = state.probeId;
    const pos = state.balloons[id];
    const box = [pos.lat - PROBE_DEG, pos.lat + PROBE_DEG, pos.lng - PROBE_DEG, pos.lng + PROBE_DEG];
    const { data } = await get(mapPath(box));
    return balloonsOf(data, o.testType).some((b) => b.propId === id);
  }
  /** Picks the balloon to watch and checks that the tiny look sees it (right after a full read, nothing has moved). */
  async function calibrate() {
    const id = Object.keys(state.balloons).find((k) => Number.isFinite(state.balloons[k].lat) && Number.isFinite(state.balloons[k].lng));
    state.probeId = id || "";
    state.probeOk = false;
    if (!id) return;
    state.probeOk = await probeLook();
    observe({ mode: "probe-check", id, ok: state.probeOk });
    console.log("tiny look on balloon " + id + ": " + (state.probeOk ? "works" : "does not see it, the zone look is used instead"));
  }

  /** Looks until `deadline`; on a change reads the city, publishes and returns true. */
  async function watch(deadline, around) {
    let looks = 0;
    const tiny = state.probeOk === true && state.probeId && state.balloons[state.probeId];
    for (;;) {
      looks++;
      let changed;
      if (tiny) { changed = !(await probeLook()); state.lastCheck = Date.now(); if (!changed) { const live = readJson(file(o.out), null); if (live) { live.checkedAt = iso(); live.freshUntil = freshUntil(true); writeJson(file(o.out), live); } } else observe({ mode: "check", probe: state.probeId, changed: true, minuteOfHour: new Date().getUTCMinutes() }); }
      else changed = await lightLook();
      if (changed) { await fullRead(); await calibrate(); save(); publish(); observe({ mode: "window", looks, changed: true, tiny: Boolean(tiny) }); save(); return true; }
      save();
      const every = tiny ? (Date.now() < around + PROBE_FAST_MIN * 60000 ? PROBE_FAST_MS : PROBE_SLOW_MS) : POLL_MS;
      if (Date.now() + every > deadline) { observe({ mode: "window", looks, changed: false, tiny: Boolean(tiny) }); save(); return false; }
      await sleep(every);
    }
  }

  try {
    if (o.now) {
      const key = active.join("|") + (nowZones ? "#zones" : "");
      if (state.active !== key) Object.assign(state, { active: key, balloons: {}, zoneBalloons: {}, zoneBytes: {}, lastFull: 0, lastCheck: 0 });
      let info = null; // what the watcher says about itself (why, balloon, hour), kept short and only plain values
      try { const j = JSON.parse(String(o.info || "").slice(0, 600)); info = {}; for (const k of ["why", "prop", "hour", "sent", "next"]) if (typeof j[k] === "string" && j[k].length <= 60) info[k] = j[k]; } catch (e) { info = null; }
      observe({ mode: "signal", cities: active, zones: zones.length, parallel: PARALLEL, info });
      console.log("signal: full read of " + active.join(", ") + " (" + zones.length + " zones, " + PARALLEL + " at a time)");
      await fullRead(); await calibrate(); save(); publish();
      return;
    }
    if (o.cycle) {
      const key = active.join("|");
      let needFull = state.lastFull === 0;
      if (state.active !== key) { Object.assign(state, { active: key, balloons: {}, zoneBalloons: {}, zoneBytes: {}, lastFull: 0, lastCheck: 0 }); needFull = true; }
      if (control.updatedAt && Date.parse(control.updatedAt) > state.lastFull) needFull = true;
      if (needFull) { console.log("switched on or changed: full read"); await fullRead(); await calibrate(); save(); publish(); }
      else if (state.probeOk === null || state.probeOk === undefined) { await calibrate(); save(); }
      const { last, next } = slots(Date.now());
      const waitMs = (target) => target - Date.now();
      if (!Object.keys(state.balloons).length) {
        // nothing to follow: one full read just after the next change minute (or now if it was missed)
        if (state.lastFull < last + 60000 && Date.now() >= last + 90000) { console.log("no balloon known: reading after the last change time"); await fullRead(); publish(); return; }
        if (waitMs(next + 90000) <= MAX_WAIT_MIN * 60000) { await sleep(waitMs(next + 90000)); await fullRead(); publish(); }
        else console.log("no balloon known: nothing to do before the next change time");
        return;
      }
      if (state.lastCheck < last) { console.log("not looked since the last change time: looking now"); if (await watch(Math.max(last + WINDOW_MIN * 60000, Date.now() + 1), last)) return; }
      if (waitMs(next - LEAD_S * 1000) <= MAX_WAIT_MIN * 60000) {
        console.log("waiting for the next change time (no request)");
        await sleep(waitMs(next - LEAD_S * 1000));
        await watch(next + WINDOW_MIN * 60000, next);
      } else console.log("next change time is far: nothing to do now");
      save();
      return;
    }

    // plain run (manual or test): the earlier behaviour
    const known = Object.keys(state.balloons);
    const minutesSince = (t) => (Date.now() - t) / 60000;
    let mode;
    if (o.forceFull) mode = "full";
    else if (!known.length) mode = minutesSince(state.lastFull) >= EMPTY_EVERY_MIN ? "full" : "skip";
    else mode = minutesSince(state.lastFull) >= FULL_EVERY_MIN ? "full" : "check";
    if (mode === "skip") { console.log("no balloon known, last full read " + Math.round(minutesSince(state.lastFull)) + " min ago: nothing asked"); return; }
    if (mode === "check") {
      const changed = await lightLook();
      save();
      if (!changed) return;
    }
    await fullRead();
    if (o.testType) { await calibrate(); save(); } // test run: also tries the tiny look on one object
  } catch (e) {
    if (e && e.refusal) {
      const network = e.status === 0; // no answer at all (not a refusal by Upland): shorter pause
      const pause = Math.max((network ? 3 : BACKOFF_MIN) * 60000, e.retryAfter * 1000);
      state.backoffUntil = Date.now() + pause;
      state.backoffNetwork = network;
      observe({ mode: "refused", status: e.status, message: e.message, pauseMin: Math.round(pause / 60000) });
      save();
      console.error("refused (" + e.message + "): stopped, next runs paused for " + Math.round(pause / 60000) + " min");
      process.exitCode = 1;
      return;
    }
    throw e;
  }
}

main().catch((e) => { console.error("scan failed: " + (e && e.stack || e)); process.exit(1); });
