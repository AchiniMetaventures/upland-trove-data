"use strict";
// Is the last Uppies scan recent? Prints "yes" when 9 cities out of 10 were read less than 6 hours ago (or --hours N).
// Used by the timed start of uppies-scan.yml, so it does not repeat a scan that another start has just made.
const fs = require("fs");

function recent(manifest, now, hours) {
  const at = Object.values((manifest && manifest.uppies) || {}).map((c) => Date.parse(c && c.scannedAt)).filter(Number.isFinite);
  const fresh = at.filter((t) => now - t < hours * 3600000).length;
  return at.length > 0 && fresh >= at.length * 0.9;
}

if (process.argv.includes("--selftest")) {
  const assert = require("assert"), now = Date.parse("2026-12-30T12:00:00Z"), m = (...h) => ({ uppies: Object.fromEntries(h.map((x, i) => ["c" + i, { scannedAt: new Date(now - x * 3600000).toISOString() }])) });
  assert.strictEqual(recent(m(1, 2, 3), now, 6), true);
  assert.strictEqual(recent(m(7, 7, 7), now, 6), false);
  assert.strictEqual(recent(m(1, 7, 7), now, 6), false);
  assert.strictEqual(recent(m(1, 1, 1, 1, 1, 1, 1, 1, 1, 40), now, 6), true); // one city left out does not count
  assert.strictEqual(recent({}, now, 6), false);
  console.log("ok");
} else {
  let manifest = {};
  try { manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8")); } catch (e) { /* no list: a scan is needed */ }
  const i = process.argv.indexOf("--hours");
  console.log(recent(manifest, Date.now(), i > 0 ? Number(process.argv[i + 1]) || 6 : 6) ? "yes" : "no");
}
