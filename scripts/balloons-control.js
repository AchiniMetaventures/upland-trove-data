// Sets what the balloon reader watches: node scripts/balloons-control.js --data DIR --switch on|off --city "Istanbul"
// Writes control.json in DIR: { on, label, cities, updatedAt }. The labels below are what the GitHub form offers.
"use strict";
const fs = require("fs");
const path = require("path");

const GROUPS = {
  "Istanbul": ["Istanbul"],
  "Miami + Miami Beach": ["Miami", "Miami Beach"]
};

const arg = (name, fallback) => { const i = process.argv.indexOf("--" + name); return i > -1 ? process.argv[i + 1] : fallback; };
const dir = arg("data", "live-data");
const sw = String(arg("switch", "")).trim().toLowerCase();
const city = String(arg("city", "")).trim();
const file = path.join(dir, "control.json");

if (sw !== "on" && sw !== "off") { console.log("no switch change"); process.exit(0); }
fs.mkdirSync(dir, { recursive: true });
let old = {};
try { old = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { /* first time */ }
let next;
if (sw === "off") next = Object.assign({}, old, { on: false, updatedAt: new Date().toISOString() });
else {
  if (!GROUPS[city]) { console.error("unknown city choice: " + city); process.exit(1); }
  next = { on: true, label: city, cities: GROUPS[city], updatedAt: new Date().toISOString() };
}
fs.writeFileSync(file + ".tmp", JSON.stringify(next, null, 1) + "\n");
fs.renameSync(file + ".tmp", file);
console.log("control: " + (next.on ? "ON, watching " + next.label : "OFF"));
