#!/usr/bin/env bash
# Publishes the data folder (live-data) as the single commit of the "live" branch. Safe to call several times in one run.
set -e
cd live-data
if [ -z "$(git status --porcelain)" ]; then echo "nothing to publish"; exit 0; fi
git config user.name "Achini Metaventures"
git config user.email "AchiniMetaventures@users.noreply.github.com"
if [ "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" != "publish" ]; then
  git checkout --quiet --orphan publish 2>/dev/null || git checkout --quiet -b publish
fi
git add -A
git commit --quiet -m "Balloons data"
git push --force "https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" publish:live
