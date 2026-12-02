#!/bin/zsh
# Freedom Offers — weekly bottleneck pull. Invoked by launchd every Friday 9am.
cd "$HOME/Claude Code/kpi-tracker" || exit 1
# refresh prod DB creds if vercel is logged in (non-interactive, never fatal)
command -v vercel >/dev/null 2>&1 && vercel env pull .env.production.local --environment=production --yes >/dev/null 2>&1 || true
# run the read-only analysis; append a dated line to the run log
echo "----- run $(date '+%Y-%m-%d %H:%M') -----" >> docs/bottleneck/cron.log
node scripts/weekly-bottleneck.mjs >> docs/bottleneck/cron.log 2>&1
echo "exit $? at $(date '+%H:%M')" >> docs/bottleneck/cron.log
