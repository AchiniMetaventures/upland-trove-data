#!/usr/bin/env bash
# Publishes the places lists as the single commit of the branch "places" (the repository does not grow).
# The version before is kept on "places-previous": to go back, push it again to "places".
set -e
cd "$1"
if [ ! -s index.json ] || [ ! -s state.json ]; then echo "nothing to publish"; exit 1; fi
node -e '
  const fs = require("fs"), crypto = require("crypto"), i = JSON.parse(fs.readFileSync("index.json", "utf8"));
  for (const e of Object.values(i.cities).concat(i.base || [])) {
    const b = fs.readFileSync(e.file);
    if (crypto.createHash("sha256").update(b).digest("hex") !== e.sha256) throw new Error(e.file + " does not match the index");
    JSON.parse(b);
  }
  if (!Object.keys(i.cities).length) throw new Error("no city");
  console.log(Object.keys(i.cities).length + " cities ready");'
if [ -z "$(git status --porcelain)" ]; then echo "no change"; exit 0; fi
URL="${PLACES_REMOTE:-https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git}"
git config user.name "Achini Metaventures"
git config user.email "noreply@users.noreply.github.com"
if git rev-parse --verify --quiet HEAD > /dev/null; then git push --quiet --force "$URL" HEAD:refs/heads/places-previous; fi
git checkout --quiet --orphan next
git add -A
git commit --quiet -m "Places lists"
git push --quiet --force "$URL" next:refs/heads/places
echo "published"
