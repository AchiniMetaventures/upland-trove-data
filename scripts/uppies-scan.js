// Uppie reader: finds, for a city, the properties whose assigned Uppie is at or above a level, and writes a small public list.
// Reads only public data (the map and the address of each property found), no login. At most 10 requests at a time,
// 0.3 s between two starts, stops at the first refusal. Nothing about owners or players is read or written.
//
//   node scripts/uppies-scan.js --cities "Los Angeles" [--min-level 7] [--zones-file zones.json] [--out uppies] [--parallel 10]
//   node scripts/uppies-scan.js --cities all
//   node scripts/uppies-scan.js --selftest
//
// Output, one file per city: uppies/<city-slug>.json
//   { schema: 2, city, scannedAt, zones, properties, minLevel, items: [[propId, level, lat, lng], ...],
//     addr: { propId: "street address" }, price: { propId: visit price in UPX }, img: { propId: "https://... Uppie portrait" } }
"use strict";

const fs = require("fs");
const path = require("path");
const progress = require("./publish-progress");
const { never } = require("./places");

const API = process.env.UPLAND_API || "https://api.prod.upland.me";
const GAP_MS = Number(process.env.UPPIES_GAP_MS) || 300;
const MAX_SPAN = 0.0701;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (name) => String(name).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

class Refusal extends Error {
  constructor(message, status) { super(message); this.refusal = true; this.status = status || 0; }
}

// A breakdown on the way (answer cut off, no answer in time, server unreachable, 502 or 504) is not a refusal: one read in several
// thousands is lost like that on some days. That same read is asked again after 1 minute, then after 5 minutes. A refusal
// (403, 429, anything unexpected) is never asked again: it stops the scan.
// 503 means "busy for now": the WHOLE scan goes quiet for 5 minutes (longer if Upland says so), then that read is asked once more.
// A second 503 on the same read, or a fourth one in the run, stops the scan.
const BUSY_MS = Number(process.env.UPPIES_BUSY_MS) || 300000;
let quietUntil = 0, busyLeft = 3;
const WAITS_MS = (process.env.UPPIES_WAITS_MS || "60000,300000").split(",").map(Number);
let secondTries = 30; // in a whole run
async function get(urlPath) {
  let wasBusy = false;
  for (let turn = 0; ; turn++) {
    while (quietUntil > Date.now()) await sleep(quietUntil - Date.now() + Math.random() * 1000);
    try { return await read(urlPath); }
    catch (e) {
      if (e && e.busy && !wasBusy && (busyLeft > 0 || quietUntil > Date.now())) { // the reads already on their way when it went quiet count as one
        wasBusy = true; turn--;
        if (quietUntil <= Date.now()) {
          busyLeft--;
          const ms = Math.min(Math.max(BUSY_MS, e.after * 1000), 900000);
          quietUntil = Date.now() + ms;
          console.error("HTTP 503: the whole scan waits " + Math.round(ms / 1000) + " s");
        }
        continue;
      }
      if (!e || !e.broken || turn >= WAITS_MS.length || secondTries <= 0) throw e;
      secondTries--;
      console.error(e.message + ": asked again in " + Math.round(WAITS_MS[turn] / 1000) + " s");
      await sleep(WAITS_MS[turn]);
    }
  }
}
const broken = (message, status) => { const e = new Refusal(message, status); e.broken = true; return e; };

async function read(urlPath) {
  let response;
  try { response = await fetch(API + urlPath, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(60000) }); }
  catch (e) { throw broken("could not reach Upland (" + ((e && e.cause && (e.cause.code || e.cause.message)) || (e && (e.name || e.message)) || "error") + ")", 0); }
  if (response.status === 502 || response.status === 504) throw broken("HTTP " + response.status, response.status);
  if (response.status === 503) { const e = new Refusal("HTTP 503", 503); e.busy = true; e.after = Number(response.headers.get("retry-after")) || 0; throw e; }
  if (response.status !== 200) throw new Refusal("HTTP " + response.status, response.status);
  let text;
  try { text = await response.text(); } catch (e) { throw broken("answer cut off", 0); }
  try { return JSON.parse(text); } catch (e) { throw new Refusal("answer is not JSON", 200); }
}

const mapPath = (b) => "/api/map?north=" + b[1] + "&south=" + b[0] + "&east=" + b[3] + "&west=" + b[2] + "&marker=true";
const quarters = (b) => { const mLat = (b[0] + b[1]) / 2, mLng = (b[2] + b[3]) / 2; return [[b[0], mLat, b[2], mLng], [b[0], mLat, mLng, b[3]], [mLat, b[1], b[2], mLng], [mLat, b[1], mLng, b[3]]].map((q) => q.map((v) => Math.round(v * 1e6) / 1e6)); };

/** One map answer -> { list: [{ id, level, lat, lng, img }] of the properties whose Uppie is at minLevel or more, total }. */
function uppiesOf(answer, minLevel) {
  const props = Array.isArray(answer) ? answer : (answer && Array.isArray(answer.properties) ? answer.properties : null);
  if (!props) throw new Refusal("map answer is not a property list", 200);
  const list = [];
  for (const prop of props) {
    const u = prop && prop.assigned_uppie;
    const level = u ? Number(u.uppieLevel) : NaN;
    if (!Number.isFinite(level) || level < minLevel) continue;
    const lat = Number(prop.centerlat), lng = Number(prop.centerlng);
    const img = typeof u.image === "string" && /^https:\/\//.test(u.image) ? u.image.slice(0, 300) : "";
    list.push({ id: String(prop.prop_id), level, img, lat: Number.isFinite(lat) ? Math.round(lat * 1e5) / 1e5 : null, lng: Number.isFinite(lng) ? Math.round(lng * 1e5) / 1e5 : null });
  }
  return { list, total: props.length };
}

/** Rolling pool: `limit` at a time, GAP_MS between two starts; after the first failure nothing new starts. */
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
      if (failure) return;
      try { results[index] = await worker(items[index], index); } catch (e) { if (!failure) failure = e; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return { results, failure };
}

async function scanCity(city, o) {
  const found = new Map();
  if (o.places) o.places.start(city.name);
  let zonesRead = 0, seen = 0;
  const readZone = async (box) => {
    const answer = await get(mapPath(box));
    zonesRead++;
    if (o.onZone) o.onZone();
    if (o.places) o.places.add(answer); // the same answer also tells what is built and planted (scripts/places.js)
    const { list, total } = uppiesOf(answer, o.minLevel);
    return { list, total, box };
  };
  const first = await pool(city.boxes, o.parallel, (box) => readZone(box));
  const retry = [];
  for (const r of first.results) {
    if (!r) continue;
    if (r.total === 0 && r.box[1] - r.box[0] > 0.01) retry.push(...quarters(r.box)); else { seen += r.total; for (const p of r.list) found.set(p.id, p); }
  }
  if (first.failure) return { failure: first.failure };
  if (retry.length) {
    const second = await pool(retry, o.parallel, (box) => readZone(box));
    for (const r of second.results) if (r) { seen += r.total; for (const p of r.list) found.set(p.id, p); }
    if (second.failure) return { failure: second.failure };
  }
  if (o.places) o.places.finish(city.name); // the whole city was read
  const sorted = [...found.values()].sort((a, b) => b.level - a.level || (a.id < b.id ? -1 : 1));
  const items = sorted.map((p) => [p.id, p.level, p.lat, p.lng]);
  const img = {};
  for (const p of sorted) if (p.img) img[p.id] = p.img;
  // second pass: the street address and the visit price of each property found (one public property read each)
  const addr = {}, price = {}, hide = new Set();
  const third = await pool(items.map((e) => e[0]), o.parallel, async (id) => {
    const data = await get("/api/properties/" + id);
    const prop = data && (data.property || data);
    if (never(prop)) { hide.add(id); delete img[id]; return; }
    const a = String((prop && prop.full_address) || "").replace(/[<>]/g, "").trim().slice(0, 120);
    if (a) addr[id] = a;
    const tp = prop && prop.teleport_price;
    if (tp !== null && tp !== undefined && tp !== "" && Number.isFinite(Number(tp)) && Number(tp) >= 0) price[id] = Math.round(Number(tp) * 100) / 100;
  });
  const file = { schema: 2, city: city.name, scannedAt: new Date().toISOString(), zones: zonesRead, properties: seen, minLevel: o.minLevel, items: items.filter((e) => !hide.has(e[0])), addr, price, img };
  return third.failure ? { file, failure: third.failure } : { file };
}

function selftest() {
  const assert = require("assert");
  assert.strictEqual(slug("São Paulo"), "sao-paulo");
  const answer = [
    { prop_id: 1, centerlat: 1.23456789, centerlng: 2.5, assigned_uppie: { uppieLevel: 10, displayName: "x", image: "https://example.test/u.png" } },
    { prop_id: 2, assigned_uppie: { uppieLevel: 8 } },
    { prop_id: 6, assigned_uppie: { uppieLevel: 6 } },
    { prop_id: 3, assigned_uppie: null },
    { prop_id: 4, assigned_uppie: { uppieLevel: "11" }, centerlat: 3, centerlng: 4 },
    { prop_id: 5 }
  ];
  const { list, total } = uppiesOf(answer, 7);
  assert.strictEqual(total, 6);
  assert.deepStrictEqual(list.map((p) => [p.id, p.level]), [["1", 10], ["2", 8], ["4", 11]]);
  assert.strictEqual(list[0].lat, 1.23457);
  assert.strictEqual(list[0].img, "https://example.test/u.png");
  assert.strictEqual(list[1].img, "");
  assert.strictEqual(quarters([0, 0.04, 0, 0.04]).length, 4);
  console.log("selftest ok");
}

async function main() {
  const a = process.argv.slice(2);
  const o = { cities: "", zonesFile: "zones.json", out: "uppies", minLevel: 7, parallel: 10 };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--selftest") return selftest();
    else if (a[i] === "--cities") o.cities = a[++i];
    else if (a[i] === "--zones-file") o.zonesFile = a[++i];
    else if (a[i] === "--out") o.out = a[++i];
    else if (a[i] === "--min-level") o.minLevel = Math.max(1, Math.min(20, Number(a[++i]) || 7));
    else if (a[i] === "--parallel") o.parallel = Math.max(1, Math.min(10, Number(a[++i]) || 10));
  }
  const zf = JSON.parse(fs.readFileSync(o.zonesFile, "utf8"));
  const okBox = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[1] && b[2] < b[3] && b[1] - b[0] <= MAX_SPAN && b[3] - b[2] <= MAX_SPAN;
  const table = zf.cities.filter((c) => c && Array.isArray(c.boxes)).map((c) => ({ name: String(c.name), boxes: c.boxes.filter(okBox) }));
  const wanted = o.cities.trim().toLowerCase() === "all" ? table.map((c) => c.name) : o.cities.split(",").map((s) => s.trim()).filter(Boolean);
  if (!wanted.length) throw new Error("no city asked (use --cities \"A,B\" or all)");
  const cities = wanted.map((n) => table.find((c) => c.name.toLowerCase() === n.toLowerCase()) || (() => { throw new Error("unknown city: " + n); })());
  fs.mkdirSync(o.out, { recursive: true });
  try { o.places = require("./places").hook(path.join(__dirname, "..")); } catch (e) { o.places = null; } // optional: never stops this scan
  let stopped = null;
  const shown = progress("uppies");
  shown.set({ total: cities.length }, true);
  let citiesDone = 0;
  const missed = []; // cities left for the next scan: the network failed three times there
  // the oldest lists first: what a scan could not read comes first in the next one
  const when = (c) => { try { return JSON.parse(fs.readFileSync(path.join(o.out, slug(c.name) + ".json"), "utf8")).scannedAt || ""; } catch (e) { return ""; } };
  const age = new Map(cities.map((c) => [c, when(c)]));
  cities.sort((x, y) => (age.get(x) < age.get(y) ? -1 : age.get(x) > age.get(y) ? 1 : 0));
  for (const city of cities) {
    const t0 = Date.now();
    let zones = 0;
    shown.set({ done: citiesDone, city: city.name, zonesDone: 0, zonesTotal: city.boxes.length });
    o.onZone = () => shown.set({ zonesDone: Math.min(++zones, city.boxes.length) });
    const r = await scanCity(city, o);
    if (r.failure && r.failure.broken && missed.length < 3) { // this city keeps its previous list, the scan goes on
      missed.push(city.name); shown.set({ done: ++citiesDone });
      console.log(city.name + ": not read (" + r.failure.message + "), previous list kept");
      continue;
    }
    if (r.failure && !r.file) { stopped = city.name + ": " + r.failure.message; console.error("STOP " + stopped); break; }
    const file = path.join(o.out, slug(city.name) + ".json");
    fs.writeFileSync(file + ".tmp", JSON.stringify(r.file) + "\n"); fs.renameSync(file + ".tmp", file);
    shown.set({ done: ++citiesDone });
    console.log(city.name + ": " + r.file.zones + " zones, " + r.file.properties + " properties, " + r.file.items.length + " Uppies at level " + o.minLevel + " or more, " + Math.round((Date.now() - t0) / 1000) + " s");
    if (r.failure) { stopped = city.name + " (addresses): " + r.failure.message; break; }
  }
  await shown.end();
  if (stopped) { console.error("Stopped at the first refusal: " + stopped); process.exitCode = 2; }
  else if (missed.length) { console.error("Not read, first in line next time: " + missed.join(", ")); process.exitCode = 2; }
}

main().catch((e) => { console.error(e && e.message || e); process.exit(1); });
