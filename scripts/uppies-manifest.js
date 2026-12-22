// Lists the uppies files in manifest.json (additive key "uppies"; every other key stays as it is).
"use strict";
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const dir = process.argv[2] || "uppies";
const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
const out = {};
for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
  const buf = fs.readFileSync(path.join(dir, f));
  const j = JSON.parse(buf.toString("utf8"));
  out[f.replace(/\.json$/, "")] = { name: j.city, file: dir + "/" + f, scannedAt: j.scannedAt, count: j.items.length, minLevel: j.minLevel, bytes: buf.length, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
}
const next = {};
for (const k of Object.keys(manifest)) { if (k === "announcement" && !("uppies" in manifest)) next.uppies = out; next[k] = k === "uppies" ? out : manifest[k]; }
if (!("uppies" in next)) next.uppies = out;
fs.writeFileSync("manifest.json", JSON.stringify(next, null, 2) + "\n");
console.log("uppies: " + Object.keys(out).length + " cities");
