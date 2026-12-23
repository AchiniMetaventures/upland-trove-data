// Publishes how far a scan is, for Achini Upland Lab: one small file progress.json, alone on the branch progress-<job>.
// No request to Upland. Does nothing outside GitHub Actions. A failure here never stops a scan.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const EVERY_MS = Number(process.env.PROGRESS_EVERY_MS) || 30000;

module.exports = function progress(job) {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY, runId = process.env.GITHUB_RUN_ID;
  const remote = process.env.PROGRESS_REMOTE || (token && repo ? "https://x-access-token:" + token + "@github.com/" + repo + ".git" : "");
  const state = { job, runId: runId || "", done: 0, total: 0, city: "", zonesDone: 0, zonesTotal: 0, updatedAt: "" };
  let dir = "", last = 0, chain = Promise.resolve();
  const git = (args) => new Promise((resolve, reject) => execFile("git", args, { cwd: dir, timeout: 30000 }, (e) => (e ? reject(e) : resolve())));
  async function push(text) {
    if (!dir) {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "progress-"));
      await git(["init", "--quiet"]);
      await git(["config", "user.name", "Achini Metaventures"]);
      await git(["config", "user.email", "noreply@users.noreply.github.com"]);
    }
    fs.writeFileSync(path.join(dir, "progress.json"), text);
    await git(["add", "progress.json"]);
    try { await git(["commit", "--quiet", "--amend", "-m", "Progress"]); } catch (e) { await git(["commit", "--quiet", "-m", "Progress"]); }
    await git(["push", "--quiet", "--force", remote, "HEAD:refs/heads/progress-" + job]);
  }
  return {
    /** Keeps the new values; publishes at most every 30 s, or right away when `now` is true. */
    set(values, now) {
      Object.assign(state, values);
      if (!remote || (!now && Date.now() - last < EVERY_MS)) return;
      last = Date.now();
      state.updatedAt = new Date().toISOString();
      const text = JSON.stringify(state) + "\n";
      chain = chain.then(() => push(text)).catch(() => console.error("progress not published"));
    },
    /** Waits for the last publication. */
    end() { this.set({}, true); return chain; },
  };
};
