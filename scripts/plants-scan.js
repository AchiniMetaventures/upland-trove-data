// Plant reader: for every city, finds the properties that hold the most plants of each species and writes a small public list.
// Reads only public data (the map), no login. At most 10 requests at a time, 0.3 s between two starts, stops at the first refusal.
//
//   node scripts/plants-scan.js --cities "Slough,Bermuda" [--zones-file zones.json] [--out plants-top] [--top 10] [--parallel 10]
//   node scripts/plants-scan.js --cities all
//   node scripts/plants-scan.js --selftest
//
// Output, one file per city: plants-top/<city-slug>.json
//   { schema: 1, city, scannedAt, zones, properties, species: { "Pine Tree": [[propId, plants, lat, lng], ...top N] }, addr: { propId: "street address" } }
// A property is counted once per plant model on it. Nothing about owners is read or written.
"use strict";

const fs = require("fs");
const path = require("path");
const progress = require("./publish-progress");
const { never } = require("./places");

const API = process.env.UPLAND_API || "https://api.prod.upland.me";
const GAP_MS = Number(process.env.PLANTS_GAP_MS) || 300;
const MAX_SPAN = 0.0701;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (name) => String(name).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const speciesOf = (p) => (String(p || "").split("/")[1] || "").replace(/_Phase\d+_.*$/, "").replace(/_/g, " ").trim();

class Refusal extends Error {
  constructor(message, status) { super(message); this.refusal = true; this.status = status || 0; }
}

async function get(urlPath) {
  let response;
  try { response = await fetch(API + urlPath, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(60000) }); }
  catch (e) { throw new Refusal("could not reach Upland (" + ((e && e.cause && (e.cause.code || e.cause.message)) || (e && (e.name || e.message)) || "error") + ")", 0); }
  if (response.status !== 200) throw new Refusal("HTTP " + response.status, response.status);
  let text;
  try { text = await response.text(); } catch (e) { throw new Refusal("answer cut off", 0); }
  try { return JSON.parse(text); } catch (e) { throw new Refusal("answer is not JSON", 200); }
}

const mapPath = (b) => "/api/map?north=" + b[1] + "&south=" + b[0] + "&east=" + b[3] + "&west=" + b[2] + "&marker=true";
const quarters = (b) => { const mLat = (b[0] + b[1]) / 2, mLng = (b[2] + b[3]) / 2; return [[b[0], mLat, b[2], mLng], [b[0], mLat, mLng, b[3]], [mLat, b[1], b[2], mLng], [mLat, b[1], mLng, b[3]]].map((q) => q.map((v) => Math.round(v * 1e6) / 1e6)); };

/** One map answer -> [{ id, lat, lng, species: { name: count } }] for the properties that hold at least one plant. */
function plantsOf(answer) {
  const props = Array.isArray(answer) ? answer : (answer && Array.isArray(answer.properties) ? answer.properties : null);
  if (!props) throw new Refusal("map answer is not a property list", 200);
  const out = [];
  for (const prop of props) {
    if (!prop) continue;
    const species = {};
    let n = 0;
    for (const m of Array.isArray(prop.models) ? prop.models : []) {
      if (!m || m.modelType !== "plant") continue;
      const sp = speciesOf(m.model || (m.lods && m.lods[0] && m.lods[0].modelUrl) || "");
      if (!sp) continue;
      species[sp] = (species[sp] || 0) + 1; n++;
    }
    if (n) {
      const lat = Number(prop.centerlat), lng = Number(prop.centerlng);
      out.push({ id: String(prop.prop_id), lat: Number.isFinite(lat) ? Math.round(lat * 1e5) / 1e5 : null, lng: Number.isFinite(lng) ? Math.round(lng * 1e5) / 1e5 : null, species });
    }
  }
  return { list: out, total: props.length };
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

/** Top N properties per species from the merged property list. */
function topOf(props, top) {
  const bySpecies = {};
  for (const p of props.values()) for (const [sp, c] of Object.entries(p.species)) (bySpecies[sp] = bySpecies[sp] || []).push([p.id, c, p.lat, p.lng]);
  const out = {};
  for (const sp of Object.keys(bySpecies).sort()) {
    out[sp] = bySpecies[sp].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, top);
  }
  return out;
}

async function scanCity(city, o) {
  const props = new Map();
  let zonesRead = 0, seen = 0;
  const readZone = async (box) => {
    const answer = await get(mapPath(box));
    zonesRead++;
    if (o.onZone) o.onZone();
    const { list, total } = plantsOf(answer);
    // an empty answer may be a zone that is too wide for the server: ask again in 4 quarters (once)
    return { list, total, box };
  };
  const first = await pool(city.boxes, o.parallel, (box) => readZone(box));
  const retry = [];
  for (const r of first.results) {
    if (!r) continue;
    if (r.total === 0 && r.box[1] - r.box[0] > 0.01) retry.push(...quarters(r.box)); else { seen += r.total; for (const p of r.list) props.set(p.id, p); }
  }
  if (first.failure) return { failure: first.failure };
  if (retry.length) {
    const second = await pool(retry, o.parallel, (box) => readZone(box));
    for (const r of second.results) if (r) { seen += r.total; for (const p of r.list) props.set(p.id, p); }
    if (second.failure) return { failure: second.failure };
  }
  const species = topOf(props, o.top);
  // second pass: the street address of each property of the lists (one public property read each, shared by every species)
  const ids = [...new Set([].concat(...Object.values(species)).map((e) => e[0]))];
  const addr = {}, hide = new Set();
  const third = await pool(ids, o.parallel, async (id) => {
    const data = await get("/api/properties/" + id);
    const prop = data && (data.property || data);
    if (never(prop)) { hide.add(id); return; }
    const a = String((prop && prop.full_address) || "").replace(/[<>]/g, "").trim().slice(0, 120);
    if (a) addr[id] = a;
  });
  for (const sp of Object.keys(species)) { species[sp] = species[sp].filter((e) => !hide.has(e[0])); if (!species[sp].length) delete species[sp]; }
  const file = { schema: 1, city: city.name, scannedAt: new Date().toISOString(), zones: zonesRead, properties: seen, species, addr };
  return third.failure ? { file, failure: third.failure } : { file };
}

function selftest() {
  const assert = require("assert");
  assert.strictEqual(speciesOf("Models/Pine_Tree_Phase3_x/a.glb"), "Pine Tree");
  assert.strictEqual(slug("São Paulo"), "sao-paulo");
  const answer = [
    { prop_id: 1, centerlat: 1.23456789, centerlng: 2.5, models: [{ modelType: "plant", model: "x/Oak_Phase1_a/b" }, { modelType: "plant", model: "x/Oak_Phase1_a/b" }, { modelType: "structure", model: "z/q" }] },
    { prop_id: 2, models: [{ modelType: "plant", model: "x/Pine_Tree_Phase2_a/b" }] },
    { prop_id: 3, models: [] }
  ];
  const { list, total } = plantsOf(answer);
  assert.strictEqual(total, 3); assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(list[0].species, { Oak: 2 });
  assert.strictEqual(list[0].lat, 1.23457);
  const m = new Map(list.map((p) => [p.id, p]));
  const t = topOf(m, 1);
  assert.deepStrictEqual(t.Oak, [["1", 2, 1.23457, 2.5]]);
  assert.strictEqual(quarters([0, 0.04, 0, 0.04]).length, 4);
  console.log("selftest ok");
}

async function main() {
  const a = process.argv.slice(2);
  const o = { cities: "", zonesFile: "zones.json", out: "plants-top", top: 10, parallel: 10 };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--selftest") return selftest();
    else if (a[i] === "--cities") o.cities = a[++i];
    else if (a[i] === "--zones-file") o.zonesFile = a[++i];
    else if (a[i] === "--out") o.out = a[++i];
    else if (a[i] === "--top") o.top = Math.max(1, Math.min(50, Number(a[++i]) || 10));
    else if (a[i] === "--parallel") o.parallel = Math.max(1, Math.min(10, Number(a[++i]) || 10));
  }
  const zf = JSON.parse(fs.readFileSync(o.zonesFile, "utf8"));
  const okBox = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[1] && b[2] < b[3] && b[1] - b[0] <= MAX_SPAN && b[3] - b[2] <= MAX_SPAN;
  const table = zf.cities.filter((c) => c && Array.isArray(c.boxes)).map((c) => ({ name: String(c.name), boxes: c.boxes.filter(okBox) }));
  const wanted = o.cities.trim().toLowerCase() === "all" ? table.map((c) => c.name) : o.cities.split(",").map((s) => s.trim()).filter(Boolean);
  if (!wanted.length) throw new Error("no city asked (use --cities \"A,B\" or all)");
  const cities = wanted.map((n) => table.find((c) => c.name.toLowerCase() === n.toLowerCase()) || (() => { throw new Error("unknown city: " + n); })());
  fs.mkdirSync(o.out, { recursive: true });
  const lines = [];
  let stopped = null;
  const shown = progress("plants");
  shown.set({ total: cities.length }, true);
  let citiesDone = 0;
  for (const city of cities) {
    const t0 = Date.now();
    let zones = 0;
    shown.set({ done: citiesDone, city: city.name, zonesDone: 0, zonesTotal: city.boxes.length });
    o.onZone = () => shown.set({ zonesDone: Math.min(++zones, city.boxes.length) });
    const r = await scanCity(city, o);
    if (r.failure && !r.file) { stopped = city.name + ": " + r.failure.message; lines.push("STOP " + stopped); break; }
    const file = path.join(o.out, slug(city.name) + ".json");
    fs.writeFileSync(file + ".tmp", JSON.stringify(r.file) + "\n"); fs.renameSync(file + ".tmp", file);
    shown.set({ done: ++citiesDone });
    lines.push(city.name + ": " + r.file.zones + " zones, " + r.file.properties + " properties, " + Object.keys(r.file.species).length + " species, " + Math.round((Date.now() - t0) / 1000) + " s");
    console.log(lines[lines.length - 1]);
    if (r.failure) { stopped = city.name + " (addresses): " + r.failure.message; break; }
  }
  console.log(lines.join("\n"));
  await shown.end();
  if (stopped) { console.error("Stopped at the first refusal: " + stopped); process.exitCode = 2; }
}

main().catch((e) => { console.error(e && e.message || e); process.exit(1); });
