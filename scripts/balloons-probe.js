// One-off connectivity probe: can Upland's public map and property reads be reached from this runner?
// Two requests at most (one small map zone, one property sheet). Stops at the first refusal. Prints no owner and no player data.
"use strict";

const API = "https://api.prod.upland.me";
// the lightest of Miami's zones: [south, north, west, east]
const ZONE = [25.8067, 25.86, -80.27, -80.22];
const IS_BALLOON = /balloon|blimp|airship|zeppelin/i;

async function get(path) {
  const started = Date.now();
  const response = await fetch(API + path, { headers: { Accept: "application/json" } });
  const text = await response.text();
  return {
    status: response.status,
    ms: Date.now() - started,
    bytes: Buffer.byteLength(text),
    type: response.headers.get("content-type") || "",
    retryAfter: response.headers.get("retry-after") || "",
    text
  };
}

function report(lines) {
  const out = lines.join("\n");
  console.log(out);
  if (process.env.GITHUB_STEP_SUMMARY) require("fs").appendFileSync(process.env.GITHUB_STEP_SUMMARY, out + "\n");
}

(async () => {
  const [south, north, west, east] = ZONE;
  const zone = await get("/api/map?north=" + north + "&south=" + south + "&east=" + east + "&west=" + west + "&marker=true");
  const lines = ["map zone: HTTP " + zone.status + ", " + zone.ms + " ms, " + zone.bytes + " bytes, " + zone.type + (zone.retryAfter ? ", retry-after " + zone.retryAfter : "")];
  if (zone.status !== 200) { report(lines.concat("stopped: the map was not answered with 200")); process.exit(1); }

  let list;
  try { list = JSON.parse(zone.text); } catch (e) { report(lines.concat("stopped: the map answer is not JSON (" + zone.text.slice(0, 80).replace(/\s+/g, " ") + ")")); process.exit(1); }
  const entries = Array.isArray(list) ? list : (list && Array.isArray(list.properties) ? list.properties : []);
  const balloons = [];
  for (const prop of entries) for (const m of (prop && prop.models) || []) if (m && m.modelType === "floating" && IS_BALLOON.test(String(m.model))) balloons.push(String(prop.prop_id));
  lines.push("entries: " + entries.length + ", balloons in this zone: " + balloons.length);

  if (!balloons.length) { report(lines.concat("no balloon in this zone: the property read was not tested")); return; }

  const sheet = await get("/api/properties/" + encodeURIComponent(balloons[0]));
  lines.push("property sheet: HTTP " + sheet.status + ", " + sheet.ms + " ms, " + sheet.bytes + " bytes");
  if (sheet.status === 200) {
    try {
      const p = JSON.parse(sheet.text);
      const city = p && (p.city && typeof p.city === "object" ? p.city.name : p.city);
      lines.push("sheet holds an address: " + Boolean(p && p.full_address) + ", city: " + (city || "none"));
    } catch (e) { lines.push("the property sheet is not JSON"); }
  }
  report(lines);
})().catch((e) => { report(["probe failed: " + (e && e.message)]); process.exit(1); });
