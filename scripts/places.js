// Places: what stands on the suggested addresses of every city (service structures built or under construction, plants), for the extension.
// The map is NOT read a second time: scripts/uppies-scan.js already reads every zone and hands each answer over (collector below).
// Only the cities that the Uppies scan does not cover are read here.
//
//   PLACES_RAW=<dir> node scripts/uppies-scan.js ...      writes <dir>/<city>.json, one per city read in full
//   node scripts/places.js --raw <dir> --out <dir> [--extra no] [--reads 2000] [--check 120] [--only "Miami,Paris"]
//   node scripts/places.js --selftest
//
// Output (branch "places", never on main: the published versions of the extension do not read it):
//   index.json        { schema: 1, updatedAt, cities: { slug: { name, city, file, scannedAt, count, bytes, sha256 } }, base: { file, count, bytes, sha256, scannedAt: { slug: time } } }
//   <city>.json       { schema: 1, name, city, names: [structures], plants: [species], items: [[propId, address, lat, lng, [name#, finished 1/0, dLat, dLng, ...], [species#, count, ...]]] }
//                     best properties first; dLat and dLng in 0.00001 degree from the centre of the property; no date inside, so the file only changes when something changed
//   base.json         the same for the addresses shipped with the extension, every city together: items also have the city slug at the end
//   state.json        what the robot remembers between two runs (3D model -> name of the structure, street addresses), not for the extension
//
// A street address and a structure name are read from the public page of ONE property, only when they are not known yet;
// a few known properties are read again at each run (--check), oldest first, as a control of the names, the addresses and the cities.
// Nothing about the players is written. Stops at the first refusal of Upland; what was already published stays.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const API = process.env.UPLAND_API || "https://api.prod.upland.me";
const GAP_MS = Number(process.env.PLACES_GAP_MS) || 300;
const PARALLEL = 6;
const MAX_SPAN = 0.0701;
const TOP = 225, TOP_BY_CITY = { "los-angeles": 400 }, TOP_PLANTS = 100, TOP_SPECIES = 10;
const NEVER = new RegExp(Buffer.from("YmFjb258bWV0YXZlcnNlbWlsbGVufF5qYW1lc3VrJA==", "base64").toString(), "i"); // owners who are never listed

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (name) => String(name).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const clean = (v, max) => String(v == null ? "" : v).replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
const hidden = (id) => sha("places:" + id).slice(0, 16);
const pathOf = (m) => String(m.model || (m.lods && m.lods[0] && m.lods[0].modelUrl) || "");
/** The 3D model without its folder prefix and its level of detail: the same for every copy of a structure. */
const keyOf = (p) => String(p).replace(/^\/?3d-models\//, "").replace(/[_-]?lod[_-]?\d.*$/i, "").toLowerCase();
const speciesOf = (p) => (String(p).split("/")[1] || "").replace(/_Phase\d+_.*$/, "").replace(/_/g, " ").trim().slice(0, 60);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const propsOf = (answer) => (Array.isArray(answer) ? answer : answer && Array.isArray(answer.properties) ? answer.properties : null);

/** The owner of a property asked not to be listed (or must not be): its address is never published. */
function never(prop) {
  const o = prop && prop.owner;
  return [prop && prop.owner_username, o && typeof o === "object" ? o.username || o.name : o].some((v) => NEVER.test(String(v == null ? "" : v).trim()));
}

// ---------- collector: fed with the map answers, one city at a time ----------

/** watch: ids whose presence matters even when nothing stands there. */
function collector(watch) {
  let city = null;
  return {
    start(name) { city = { name, seen: 0, props: new Map(), empty: new Set() }; },
    add(answer) {
      const list = propsOf(answer);
      if (!city || !list) return;
      city.seen += list.length;
      for (const prop of list) {
        if (!prop || !/^\d{5,20}$/.test(String(prop.prop_id))) continue;
        const id = String(prop.prop_id);
        let rec = city.props.get(id);
        for (const m of Array.isArray(prop.models) ? prop.models : []) {
          if (!m) continue;
          const plant = m.modelType === "plant", service = m.modelType === "building" && m.subType === "service";
          if (!plant && !service) continue;
          if (!rec) { rec = { c: [num(prop.centerlat), num(prop.centerlng)], s: new Map(), p: new Map() }; city.props.set(id, rec); }
          // a property cut by two zones comes twice, each time with its models of that zone: the number of the model avoids counting it twice
          if (plant) { const sp = speciesOf(pathOf(m)); if (sp) rec.p.set(m.propModelID === undefined || m.propModelID === null ? "n" + rec.p.size : String(m.propModelID), sp); }
          else rec.s.set(String(m.propModelID), [keyOf(pathOf(m)), m.constructionStatus === "completed" ? 1 : 0, num(m.lat), num(m.lng)]);
        }
        if (!rec && watch && watch.has(id)) city.empty.add(id);
      }
    },
    finish() {
      const c = city; city = null;
      if (!c) return null;
      const props = {};
      for (const [id, r] of c.props) {
        const p = {};
        for (const sp of r.p.values()) p[sp] = (p[sp] || 0) + 1;
        props[id] = { c: r.c, s: [...r.s].map(([n, x]) => [n, ...x]), p };
      }
      return { name: c.name, scannedAt: new Date().toISOString(), seen: c.seen, props, empty: [...c.empty].filter((id) => !props[id]) };
    }
  };
}

const readJson = (file, other) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return other; } };
const listJson = (dir) => { try { return fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort(); } catch (e) { return []; } };
function writeWhole(file, text) { fs.writeFileSync(file + ".tmp", text); fs.renameSync(file + ".tmp", file); }

/** The addresses already published for the extension: { id: { a: address, slug } } and the ids of each list. */
function published(root) {
  const known = {}, lists = {}, order = {};
  for (const f of listJson(path.join(root, "extended"))) {
    const s = f.replace(/\.json$/, ""), j = readJson(path.join(root, "extended", f), {});
    lists[s] = [];
    for (const i of Array.isArray(j.items) ? j.items : []) {
      // the same address in two cities: one of them is wrong, the page of the property tells which
      known[i.propId] = { a: clean(i.address, 120), slug: s, guess: Boolean(known[i.propId]) };
      lists[s].push(String(i.propId));
    }
    order[s] = j.name;
  }
  for (const f of listJson(path.join(root, "plants-top"))) {
    const s = f.replace(/\.json$/, ""), j = readJson(path.join(root, "plants-top", f), {});
    for (const [id, a] of Object.entries(j.addr || {})) { if (!known[id]) known[id] = { a: clean(a, 120), slug: s, guess: true }; (lists[s] = lists[s] || []).push(id); }
  }
  const base = readJson(path.join(root, "scripts", "places-base.json"), { cities: {} }).cities;
  for (const [s, rows] of Object.entries(base)) for (const [id, a] of rows) if (!known[id] || known[id].guess) known[id] = { a: clean(a, 120), slug: s };
  return { known, lists, base };
}
const watchOf = (pub) => new Set([].concat(...Object.values(pub.lists), ...Object.values(pub.base).map((rows) => rows.map((r) => r[0]))).map(String));

/** The hook of uppies-scan.js: null when PLACES_RAW is not set. A failure here never reaches the Uppies scan. */
function hook(root) {
  const dir = process.env.PLACES_RAW;
  if (!dir) return null;
  let c = null;
  const quiet = (fn) => { try { fn(); } catch (e) { c = null; console.error("places: " + (e && e.message)); } };
  quiet(() => { fs.mkdirSync(dir, { recursive: true }); c = collector(watchOf(published(root))); });
  return {
    start: (name) => quiet(() => c && c.start(name)),
    add: (answer) => quiet(() => c && c.add(answer)),
    finish: (name) => quiet(() => { const r = c && c.finish(); if (r) writeWhole(path.join(dir, slug(name) + ".json"), JSON.stringify(r)); })
  };
}

// ---------- requests ----------

class Refusal extends Error { constructor(message) { super(message); this.refusal = true; } }
let lastStart = 0, requests = 0;
async function get(urlPath) {
  const wait = lastStart + GAP_MS - Date.now();
  lastStart = Math.max(Date.now(), lastStart + GAP_MS);
  if (wait > 0) await sleep(wait);
  requests++;
  let response;
  try { response = await fetch(API + urlPath, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(60000) }); }
  catch (e) { throw new Refusal("could not reach Upland (" + ((e && e.cause && e.cause.code) || (e && e.name) || "error") + ")"); }
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Refusal("HTTP " + response.status);
  try { return JSON.parse(await response.text()); } catch (e) { throw new Refusal("answer is not JSON"); }
}
/** Up to PARALLEL at a time; after the first failure nothing new starts. Returns the failure, or null. */
async function pool(items, worker) {
  let next = 0, failure = null;
  const lane = async () => { while (!failure && next < items.length) { const item = items[next++]; try { await worker(item); } catch (e) { failure = failure || e; } } };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, lane));
  return failure;
}
const quarters = (b) => { const a = (b[0] + b[1]) / 2, c = (b[2] + b[3]) / 2; return [[b[0], a, b[2], c], [b[0], a, c, b[3]], [a, b[1], b[2], c], [a, b[1], c, b[3]]]; };
/** Reads the map of one city that the Uppies scan does not cover. */
async function readCity(name, boxes, watch) {
  const c = collector(watch);
  c.start(name);
  const again = [];
  const zone = (last) => async (b) => {
    const answer = await get("/api/map?north=" + b[1] + "&south=" + b[0] + "&east=" + b[3] + "&west=" + b[2] + "&marker=true");
    const list = propsOf(answer);
    if (!list) throw new Refusal("map answer is not a property list");
    if (!list.length && !last && b[1] - b[0] > 0.01) again.push(...quarters(b)); else c.add(answer);
  };
  const failure = (await pool(boxes, zone(false))) || (await pool(again, zone(true)));
  if (failure) throw failure;
  return c.finish();
}

// ---------- building the files ----------

const finished = (p) => p.s.reduce((n, x) => n + x[2], 0);
const kinds = (p) => new Set(p.s.filter((x) => x[2]).map((x) => x[1])).size;
const plantsIn = (p) => Object.values(p.p).reduce((n, x) => n + x, 0);

/** The properties worth listing in a city, best first: most finished structures, then the richest in plants, then the 10 best of each species. */
function choose(raw, s, belongs) {
  const all = Object.entries(raw.props).filter(([id]) => belongs(id));
  const byId = (a, b) => (a[0] < b[0] ? -1 : 1);
  const out = new Set();
  const structures = all.map(([id, p]) => [id, finished(p), kinds(p), plantsIn(p)]).filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1] || b[2] - a[2] || b[3] - a[3] || byId(a, b));
  for (const x of structures.slice(0, TOP_BY_CITY[s] || TOP)) out.add(x[0]);
  const green = all.map(([id, p]) => [id, Object.keys(p.p).length, plantsIn(p)]).filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1] || b[2] - a[2] || byId(a, b));
  for (const x of green.slice(0, TOP_PLANTS)) out.add(x[0]);
  const bySpecies = {};
  for (const [id, p] of all) for (const [sp, n] of Object.entries(p.p)) (bySpecies[sp] = bySpecies[sp] || []).push([id, n]);
  for (const sp of Object.keys(bySpecies).sort()) for (const x of bySpecies[sp].sort((a, b) => b[1] - a[1] || byId(a, b)).slice(0, TOP_SPECIES)) out.add(x[0]);
  return [...out];
}

/** One file. rows: [[id, address, prop record or null, extra...]]. A property with a structure whose name is unknown is left out: the extension reads it itself. */
function pack(head, rows, names) {
  const N = [], P = [], ni = new Map(), pi = new Map();
  const at = (list, map, v) => { if (!map.has(v)) { map.set(v, list.length); list.push(v); } return map.get(v); };
  const items = [];
  let unnamed = 0;
  const e5 = (v) => Math.round(v * 1e5);
  for (const [id, address, p, ...extra] of rows) {
    if (p && p.s.some((x) => !names[x[1]])) { unnamed++; continue; }
    const lat = p ? Math.round(p.c[0] * 1e5) / 1e5 : 0, lng = p ? Math.round(p.c[1] * 1e5) / 1e5 : 0;
    const s = [], g = [];
    if (p) {
      for (const x of p.s.slice().sort((a, b) => Number(a[0]) - Number(b[0])).slice(0, 300)) s.push(at(N, ni, names[x[1]]), x[2], e5(x[3]) - e5(lat), e5(x[4]) - e5(lng));
      for (const [sp, n] of Object.entries(p.p).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) g.push(at(P, pi, sp), n);
    }
    items.push([id, address, lat, lng, s, g, ...extra]);
  }
  return { text: JSON.stringify(Object.assign({ schema: 1 }, head, { names: N, plants: P, items })) + "\n", count: items.length, unnamed };
}

async function build(o) {
  const root = path.join(__dirname, "..");
  const day = Math.floor(Date.now() / 864e5);
  const pub = published(root), watch = watchOf(pub);
  const zones = readJson(path.join(root, "zones.json"), { cities: [] }).cities.filter((c) => c && Array.isArray(c.boxes));
  const okBox = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[1] && b[2] < b[3] && b[1] - b[0] <= MAX_SPAN && b[3] - b[2] <= MAX_SPAN;
  const only = o.only ? new Set(o.only.split(",").map(slug)) : null;
  fs.mkdirSync(o.out, { recursive: true });
  const old = readJson(path.join(o.out, "index.json"), { cities: {} });
  const state = readJson(path.join(o.out, "state.json"), {});
  const names = state.names || {};        // 3D model -> name shown by the game
  const addr = state.addr || {};          // id -> [address, city slug, day of the last reading (0 = never read here)]
  const skip = state.skip || {};          // properties that are never listed (hidden number -> day)
  const seen = state.seen || {};          // city slug -> properties seen at the last good run
  for (const [h, d] of Object.entries(skip)) if (day - d > 60) delete skip[h]; // looked at again: the property may have been sold
  for (const [id, k] of Object.entries(pub.known)) if (!addr[id]) addr[id] = [k.a, k.slug, 0];

  // 1. the cities: handed over by the Uppies scan, or read here
  const raws = {};
  let failure = null;
  for (const f of listJson(o.raw)) { const s = f.replace(/\.json$/, ""), r = readJson(path.join(o.raw, f), null); if (r && r.props && (!only || only.has(s))) raws[s] = r; }
  if (o.extra) for (const c of zones) {
    const s = slug(c.name);
    if (raws[s] || (only && !only.has(s))) continue;
    try { raws[s] = await readCity(c.name, c.boxes.filter(okBox), watch); } catch (e) { failure = e; break; }
  }
  // a city that suddenly looks half empty is an answer to distrust: its published file is kept
  const recent = (s) => Boolean(old.cities[s]) && Date.now() - Date.parse(old.cities[s].scannedAt) < 5 * 864e5; // after 5 days the new answer is believed
  for (const s of Object.keys(raws)) {
    if (seen[s] && recent(s) && raws[s].seen < seen[s] * 0.6) { console.log("kept as it was (only " + raws[s].seen + " properties instead of " + seen[s] + "): " + raws[s].name); delete raws[s]; }
    else seen[s] = raws[s].seen;
  }
  if (!Object.keys(raws).length) throw failure || new Error("no city to build");

  // 2. what has to be read: names not known yet, addresses not known yet, then the control
  // an address of the plant lists was never checked (owner, city): it counts as unknown until the page of the property is read here
  const sure = (id) => Boolean(addr[id]) && (addr[id][2] > 0 || Boolean(pub.known[id] && !pub.known[id].guess));
  const cityOf = (id) => (sure(id) ? addr[id][1] : "");
  const place = {}; // id -> record, wherever it was seen
  for (const r of Object.values(raws)) for (const [id, p] of Object.entries(r.props)) { const q = place[id]; if (!q || p.s.length + plantsIn(p) > q.s.length + plantsIn(q)) place[id] = p; }
  const picked = {};
  const pickAll = () => { for (const [s, r] of Object.entries(raws)) picked[s] = choose(r, s, (id) => (!cityOf(id) || cityOf(id) === s) && !skip[hidden(id)]); };
  let trusted = null; // the names as they were before the control
  let checked = 0, wrong = 0, compared = 0, learned = 0, added = 0, removed = 0, reads = 0;
  async function readProperty(id) {
    reads++;
    const data = await get("/api/properties/" + id);
    const prop = data && (data.property || data);
    if (!prop || String(prop.prop_id) !== String(id)) { skip[hidden(id)] = day; return; } // the page does not exist: looked at again in 60 days
    if (never(prop)) { if (!skip[hidden(id)]) removed++; skip[hidden(id)] = day; return; }
    delete skip[hidden(id)];
    const c = prop.city && typeof prop.city === "object" ? prop.city.name : prop.city || prop.city_name;
    const a = clean(prop.full_address, 120), s = slug(c || "");
    if (a) { if (!sure(id)) added++; addr[id] = [a, s || cityOf(id), day]; }
    const real = new Map((Array.isArray(prop.buildings) ? prop.buildings : prop.building ? [prop.building] : []).filter(Boolean).map((b) => [String(b.propModelID), clean(b.buildingName, 90)]));
    for (const x of (place[id] || { s: [] }).s) {
      const n = real.get(x[0]);
      if (!n) continue;
      if (!names[x[1]]) { names[x[1]] = n; learned++; } else { compared++; if ((trusted || names)[x[1]] !== n) wrong++; names[x[1]] = n; }
    }
  }
  const budget = () => Math.max(0, o.reads - reads);
  async function run(ids) { if (!failure && ids.length) failure = await pool(ids, readProperty); }
  // names: the fewest properties that show every unknown model, in the properties to list first
  async function learn() {
    const want = new Map(); // model -> how many listed properties need it
    const ids = new Set([].concat(...Object.values(picked), ...Object.values(pub.lists), ...Object.values(pub.base).map((r) => r.map((x) => x[0]))));
    const need = [];
    for (const id of ids) { const p = place[id]; if (!p) continue; const k = [...new Set(p.s.map((x) => x[1]).filter((m) => !names[m]))]; if (k.length) { need.push([id, k]); for (const m of k) want.set(m, (want.get(m) || 0) + 1); } }
    const got = new Set(), out = [];
    need.sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
    for (const [id, k] of need) { if (k.every((m) => got.has(m))) continue; for (const m of k) got.add(m); out.push(id); if (out.length >= Math.min(400, budget())) break; }
    await run(out);
  }
  pickAll();
  await learn();
  for (let round = 0; round < 4 && !failure && budget(); round++) { // a neighbour of the next city, once read, leaves its place to the following property
    const lists = Object.entries(picked).map(([s, l]) => [...new Set(l.concat((pub.lists[s] || []).filter((id) => raws[s].props[id])))].filter((id) => !sure(id) && !skip[hidden(id)]));
    const todo = [];
    for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) todo.push(l[i]); // the best of every city first
    const now = [...new Set(todo)].slice(0, budget());
    if (!now.length) break;
    await run(now);
    pickAll();
    await learn();
  }
  const rotation = [...new Set([].concat(...Object.values(picked), ...Object.values(pub.lists)))].filter((id) => sure(id) && addr[id][2] < day && !skip[hidden(id)] && raws[cityOf(id)])
    .sort((a, b) => addr[a][2] - addr[b][2] || (sha(a) < sha(b) ? -1 : 1)).slice(0, o.check);
  const before = [compared, wrong];
  trusted = Object.assign({}, names);
  if (!failure) { checked = rotation.length; await run(rotation); pickAll(); }
  if (compared - before[0] >= 40 && (wrong - before[1]) / (compared - before[0]) > 0.2) throw new Error("the control found " + (wrong - before[1]) + " wrong names out of " + (compared - before[0]) + ": nothing is published");

  // 3. the files
  const index = { schema: 1, updatedAt: new Date().toISOString(), cities: Object.assign({}, old.cities), base: old.base || null };
  const lines = [];
  for (const [s, r] of Object.entries(raws)) {
    const empty = new Set(r.empty || []);
    const mine = (id) => sure(id) && cityOf(id) === s && !skip[hidden(id)];
    const ids = [...new Set(picked[s].concat((pub.lists[s] || []).filter((id) => r.props[id] || empty.has(id))))].filter(mine);
    const f = pack({ name: r.name, city: r.name.toUpperCase() }, ids.map((id) => [id, addr[id][0], r.props[id] || null]), names);
    if (!f.count) { delete index.cities[s]; continue; }
    const was = old.cities[s];
    if (was && recent(s) && f.count < was.count * 0.6) { console.log("kept as it was (" + f.count + " addresses instead of " + was.count + "): " + r.name); continue; }
    writeWhole(path.join(o.out, s + ".json"), f.text);
    index.cities[s] = { name: r.name, city: r.name.toUpperCase(), file: s + ".json", scannedAt: r.scannedAt, count: f.count, bytes: Buffer.byteLength(f.text), sha256: sha(f.text) };
    lines.push(r.name + ": " + f.count + " addresses, " + Math.round(Buffer.byteLength(f.text) / 1024) + " KB" + (f.unnamed ? ", " + f.unnamed + " left out (a structure without a name yet)" : ""));
  }
  if (!only && Object.keys(pub.base).filter((s) => raws[s]).length >= Object.keys(pub.base).length * 0.9) { // a run on a few cities leaves it as it is
    const rows = [], when = {};
    for (const [s, list] of Object.entries(pub.base)) {
      const r = raws[s];
      if (!r) continue;
      const empty = new Set(r.empty || []);
      when[s] = r.scannedAt;
      for (const [id] of list) if (sure(id) && !skip[hidden(id)] && (r.props[id] || empty.has(id))) rows.push([id, addr[id][0], r.props[id] || null, s]);
    }
    const f = pack({ name: "Base", city: "" }, rows, names);
    if (f.count) { writeWhole(path.join(o.out, "base.json"), f.text); index.base = { file: "base.json", count: f.count, bytes: Buffer.byteLength(f.text), sha256: sha(f.text), scannedAt: when }; }
  }
  writeWhole(path.join(o.out, "state.json"), JSON.stringify({ names, addr, skip, seen }) + "\n");
  writeWhole(path.join(o.out, "index.json"), JSON.stringify(index) + "\n");
  console.log(lines.join("\n"));
  const waiting = new Set([].concat(...Object.values(picked)).filter((id) => !sure(id))).size;
  console.log("places: " + lines.length + " cities, " + requests + " requests (" + reads + " properties), " + learned + " new names, " + added + " new addresses, " + removed + " left out for good, " + waiting + " addresses for the next runs, control " + checked + " properties: " + (compared - before[0]) + " names compared, " + (wrong - before[1]) + " corrected");
  if (failure) { console.error("Stopped at the first refusal: " + failure.message + " (what was read is kept)"); }
}

function selftest() {
  const assert = require("assert");
  const b = (n, model, done) => ({ modelType: "building", subType: "service", propModelID: n, model, constructionStatus: done ? "completed" : "processing", lat: 1.00012, lng: 2.00034 });
  assert.strictEqual(keyOf("3d-models/service_structures/kiosks/Pizza_lod_0.gltf"), "service_structures/kiosks/pizza");
  assert.strictEqual(keyOf("service_structures/kiosks/Pizza_lod_2.gltf"), "service_structures/kiosks/pizza");
  assert.strictEqual(speciesOf("plants/Maple_Tree_Phase5_Winter/lod-0.gltf"), "Maple Tree");
  const c = collector(new Set(["10003"]));
  c.start("Testville");
  c.add([{ prop_id: 10001, centerlat: 1, centerlng: 2, models: [b(1, "a/x_lod_0.gltf", true), { modelType: "building", subType: "residential", propModelID: 9, model: "h/h_lod_0.gltf" }] }, { prop_id: 10003, models: [] }]);
  c.add([{ prop_id: 10001, centerlat: 1, centerlng: 2, models: [b(1, "a/x_lod_0.gltf", true), b(2, "a/y_lod_0.gltf", false), { modelType: "plant", propModelID: 5, model: "plants/Oak_Phase1_a/lod-0.gltf" }] }]);
  const r = c.finish();
  assert.strictEqual(r.props["10001"].s.length, 2); assert.deepStrictEqual(r.props["10001"].p, { Oak: 1 }); assert.deepStrictEqual(r.empty, ["10003"]);
  assert.deepStrictEqual(choose(r, "testville", () => true), ["10001"]);
  const f = JSON.parse(pack({ name: "T", city: "T" }, [["10001", "1 A ST", r.props["10001"]], ["10003", "3 A ST", null]], { "a/x": "Shop X", "a/y": "Shop Y" }).text);
  assert.deepStrictEqual(f.items, [["10001", "1 A ST", 1, 2, [0, 1, 12, 34, 1, 0, 12, 34], [0, 1]], ["10003", "3 A ST", 0, 0, [], []]]);
  assert.strictEqual(pack({}, [["10001", "1 A ST", r.props["10001"]]], { "a/x": "Shop X" }).unnamed, 1);
  assert.ok(!never({ owner_username: "someone" })); assert.ok(!never({})); assert.ok(never({ owner: { username: NEVER.source.split("|")[1] + "77" } }));
  assert.ok(NEVER.source.length > 10);
  console.log("selftest ok");
}

module.exports = { hook, never };
if (require.main === module) {
  const a = process.argv.slice(2), o = { raw: "", out: "", extra: true, reads: 2000, check: 120, only: "" };
  if (a.includes("--selftest")) selftest();
  else {
    for (let i = 0; i < a.length; i += 2) { const k = a[i].replace(/^--/, ""); o[k] = k === "extra" ? a[i + 1] !== "no" : k === "reads" || k === "check" ? Math.max(0, Math.min(8000, Number(a[i + 1]) || 0)) : a[i + 1]; }
    if (!o.raw || !o.out) { console.error("use --raw <dir> --out <dir>"); process.exit(1); }
    build(o).catch((e) => { console.error((e && e.message) || e); process.exit(1); });
  }
}
