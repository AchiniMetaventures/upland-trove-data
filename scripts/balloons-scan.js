// Balloon reader: finds the hot air balloons hovering over Upland properties and writes a small public list.
// Reads only public data (the map and property sheets), no login. Three requests at a time at most, stops at the first refusal.
//
//   node scripts/balloons-scan.js [--data DIR] [--boxes FILE] [--force-full]
//   test run with another kind of asset:  --test-type car --max-zones 2 --max-sheets 3 --out balloons-test.json --state state-test.json
//
// What one run does:
//   - no balloon known: reads every zone, but only when the last full read is older than EMPTY_EVERY_MIN minutes;
//   - balloons known: reads only the lightest zone that holds one; a change there, or an old full read, starts a full read;
//   - a full read lists the balloons of every zone, then reads the property sheet of each new balloon (real city, address);
//   - a refusal (429, 403, 503, a page that is not JSON) stops everything and pauses the next runs.
"use strict";

const fs = require("fs");
const path = require("path");

const API = process.env.UPLAND_API || "https://api.prod.upland.me";
const PARALLEL = Number(process.env.BALLOON_PARALLEL) || 3;
const GAP_MS = Number(process.env.BALLOON_GAP_MS) || 300;
const FULL_EVERY_MIN = 60;       // balloons known: a full read at least this often
const EMPTY_EVERY_MIN = 120;     // no balloon known: a full read this often
const BACKOFF_MIN = 15;          // pause after a refusal (or what Retry-After says, if longer)
const FRESH_KNOWN_MIN = 90;      // balloons known: the file counts as fresh this long after a check
const FRESH_EMPTY_MIN = 150;     // no balloon known: this long after a full read
const OBSERVATION_LINES = 4000;
const IS_BALLOON = /balloon|blimp|airship|zeppelin/i;

function parseArgs(argv) {
  const o = { data: "live-data", boxes: "balloons.json", out: "balloons-live.json", state: "state.json", forceFull: false, testType: "", maxZones: 0, maxSheets: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force-full") o.forceFull = true;
    else if (a === "--data") o.data = argv[++i];
    else if (a === "--boxes") o.boxes = argv[++i];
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
  try { response = await fetch(API + urlPath, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30000) }); }
  catch (e) { throw new Refusal("could not reach Upland", 0, 0); }
  if (response.status !== 200) throw new Refusal("HTTP " + response.status, response.status, response.headers.get("retry-after"));
  let text;
  try { text = await response.text(); } catch (e) { throw new Refusal("answer cut off", 0, 0); }
  try { return { data: JSON.parse(text), bytes: Buffer.byteLength(text) }; }
  catch (e) { throw new Refusal("answer is not JSON", 200, 0); }
}

/** Rolling pool: `limit` at a time, GAP_MS between two starts. After the first failure nothing new starts, started ones finish and are kept. */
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
      if (hit) { out.push({ propId: String(prop.prop_id), model: String(m.model || (m.lods && m.lods[0] && m.lods[0].modelUrl) || "") }); break; }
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

async function main() {
  const o = parseArgs(process.argv.slice(2));
  fs.mkdirSync(o.data, { recursive: true });
  const file = (n) => path.join(o.data, n);
  const now = Date.now();
  const iso = () => new Date().toISOString();
  const cfg = readJson(o.boxes, null);
  if (!cfg || !Array.isArray(cfg.cities)) throw new Error("no city list in " + o.boxes);
  const cityNames = cfg.cities.map((c) => c.name);
  let zones = [];
  for (const c of cfg.cities) for (const b of c.boxes) zones.push({ city: c.name, box: b, key: zoneKey(b) });
  if (o.maxZones) zones = zones.slice(0, o.maxZones);

  const state = Object.assign({ version: 1, lastFull: 0, lastCheck: 0, backoffUntil: 0, balloons: {}, zoneBytes: {}, zoneBalloons: {}, sheets: {} }, readJson(file(o.state), {}));
  const obsFile = file(o.testType ? "observations-test.jsonl" : "observations.jsonl");
  const observe = (entry) => { fs.appendFileSync(obsFile, JSON.stringify(Object.assign({ t: iso() }, entry)) + "\n"); trimObservations(obsFile); };
  const save = () => writeJson(file(o.state), state);

  if (state.backoffUntil > now) { console.log("paused until " + new Date(state.backoffUntil).toISOString() + ": nothing asked"); return; }

  const known = Object.keys(state.balloons);
  const minutesSince = (t) => (now - t) / 60000;
  let mode;
  if (o.forceFull) mode = "full";
  else if (!known.length) mode = minutesSince(state.lastFull) >= EMPTY_EVERY_MIN ? "full" : "skip";
  else mode = minutesSince(state.lastFull) >= FULL_EVERY_MIN ? "full" : "check";

  try {
    if (mode === "skip") { console.log("no balloon known, last full read " + Math.round(minutesSince(state.lastFull)) + " min ago: nothing asked"); return; }

    if (mode === "check") {
      // the lightest zone that holds a known balloon
      const held = zones.filter((z) => (state.zoneBalloons[z.key] || []).length);
      held.sort((a, z) => (state.zoneBytes[a.key] || 1e12) - (state.zoneBytes[z.key] || 1e12));
      if (!held.length) mode = "full";
      else {
        const z = held[0];
        const { data, bytes } = await get(mapPath(z.box));
        state.zoneBytes[z.key] = bytes;
        const now1 = balloonsOf(data, o.testType).map((b) => b.propId).sort();
        const before = (state.zoneBalloons[z.key] || []).slice().sort();
        state.lastCheck = Date.now();
        if (JSON.stringify(now1) === JSON.stringify(before)) {
          observe({ mode: "check", zone: z.key, changed: false, ids: now1 });
          save();
          const live = readJson(file(o.out), null);
          if (live) { live.checkedAt = iso(); live.freshUntil = new Date(Date.now() + FRESH_KNOWN_MIN * 60000).toISOString(); writeJson(file(o.out), live); }
          console.log("check: zone " + z.key + " unchanged (" + now1.length + " balloons)");
          return;
        }
        observe({ mode: "check", zone: z.key, changed: true, before, ids: now1 });
        console.log("check: zone " + z.key + " changed, full read");
        mode = "full";
      }
    }

    // full read
    const found = new Map(); // propId -> { model, zone }
    const zoneBalloons = {}, zoneBytes = {};
    const { failure } = await pool(zones, PARALLEL, async (z) => {
      const { data, bytes } = await get(mapPath(z.box));
      zoneBytes[z.key] = bytes;
      const list = balloonsOf(data, o.testType);
      zoneBalloons[z.key] = list.map((b) => b.propId);
      for (const b of list) if (!found.has(b.propId)) found.set(b.propId, { model: b.model, zone: z.key, boxCity: z.city });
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
      const sheet = { a: String((data && data.full_address) || "").trim(), c: typeof c === "string" ? c.trim() : "" };
      if (sheet.c) state.sheets[id] = sheet; else sheetsNoCity[id] = sheet; // no city: asked again at the next full read
    });
    const sheetFailure = sheetRun.failure;

    // the list: each balloon under its real city
    const byCity = new Map(cityNames.map((n) => [n, []]));
    for (const [id, f] of found) {
      const sheet = state.sheets[id] || sheetsNoCity[id];
      const city = canonicalCity((sheet && sheet.c) || f.boxCity, cityNames);
      if (!byCity.has(city)) byCity.set(city, []);
      byCity.get(city).push({ propId: id, model: f.model, address: (sheet && sheet.a) || "" });
    }
    const out = { schemaVersion: 1, scannedAt: iso(), checkedAt: iso(), freshUntil: new Date(Date.now() + (found.size ? FRESH_KNOWN_MIN : FRESH_EMPTY_MIN) * 60000).toISOString(), complete: !sheetFailure, cities: [...byCity].map(([name, balloons]) => ({ name, balloons: balloons.sort((a, z) => a.model.localeCompare(z.model) || a.propId.localeCompare(z.propId)) })) };
    writeJson(file(o.out), out);
    state.balloons = Object.fromEntries([...found].map(([id, f]) => [id, { zone: f.zone }]));
    state.lastFull = sheetFailure ? 0 : Date.now(); // incomplete: the next run reads everything again (known sheets are not asked twice)
    state.lastCheck = Date.now();
    // keep the sheet cache small: only balloons seen now or recently
    const ids = Object.keys(state.sheets);
    if (ids.length > 600) for (const id of ids.slice(0, ids.length - 600)) delete state.sheets[id];
    observe({ mode: "full", count: found.size, zones: zones.length, bytes: Object.values(zoneBytes).reduce((a, b) => a + b, 0), balloons: [...found].map(([id, f]) => ({ id, zone: f.zone })) });
    save();
    console.log("full read: " + found.size + " balloons in " + zones.length + " zones" + (sheetFailure ? " (property sheets incomplete: " + sheetFailure.message + ")" : ""));
    if (sheetFailure) throw sheetFailure;
  } catch (e) {
    if (e && e.refusal) {
      const pause = Math.max(BACKOFF_MIN * 60000, e.retryAfter * 1000);
      state.backoffUntil = Date.now() + pause;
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
