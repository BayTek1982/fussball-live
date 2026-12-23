#!/usr/bin/env bash
# Speichert neue Daten im Repository
git config user.name "Ergebnis-Bot"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git add data
if git diff --cached --quiet; then echo "Nichts Neues."; exit 0; fi
git commit -q -m "$1 $(TZ=Europe/Berlin date '+%d.%m.%Y %H:%M')"
for i in 1 2 3; do
  git pull -q --rebase -X theirs origin "${GITHUB_REF_NAME}" && git push -q && exit 0
  sleep 5
done
exit 1
