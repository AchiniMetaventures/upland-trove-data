// Lists the plants-top files in manifest.json (additive key "plantsTop"; every other key stays as it is).
"use strict";
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const dir = process.argv[2] || "plants-top";
const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
const out = {};
for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
  const buf = fs.readFileSync(path.join(dir, f));
  const j = JSON.parse(buf.toString("utf8"));
  out[f.replace(/\.json$/, "")] = { name: j.city, file: dir + "/" + f, scannedAt: j.scannedAt, properties: j.properties, bytes: buf.length, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
}
// keep the key order: plantsTop goes just before "announcement" when it is new
const next = {};
for (const k of Object.keys(manifest)) { if (k === "announcement" && !("plantsTop" in manifest)) next.plantsTop = out; next[k] = k === "plantsTop" ? out : manifest[k]; }
if (!("plantsTop" in next)) next.plantsTop = out;
fs.writeFileSync("manifest.json", JSON.stringify(next, null, 2) + "\n");
console.log("plantsTop: " + Object.keys(out).length + " cities");
