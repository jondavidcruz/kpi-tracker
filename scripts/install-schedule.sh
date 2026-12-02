#!/bin/zsh
# Freedom Offers — one-shot setup for the weekly bottleneck report (Fri 8am).
# Run once:  zsh ~/Claude\ Code/kpi-tracker/scripts/install-schedule.sh
REPO="$HOME/Claude Code/kpi-tracker"
PLIST_SRC="$REPO/scripts/com.freedomoffers.weekly-bottleneck.plist"
PLIST_DST="$HOME/Library/LaunchAgents/com.freedomoffers.weekly-bottleneck.plist"
cd "$REPO" || { echo "repo not found at $REPO"; exit 1; }

echo "[1/4] Pulling PRODUCTION database creds (one-time)…"
if command -v vercel >/dev/null 2>&1; then
  vercel env pull .env.production.local --environment=production --yes \
    || echo "   ! vercel pull failed — run 'vercel link' (pick kpi-tracker) then re-run this script."
else
  echo "   ! vercel CLI missing — install once with: npm i -g vercel"
fi

echo "[2/4] Installing the Friday 8:00am schedule…"
mkdir -p "$HOME/Library/LaunchAgents"
cp "$PLIST_SRC" "$PLIST_DST"
launchctl unload "$PLIST_DST" 2>/dev/null
launchctl load "$PLIST_DST" && echo "   ✓ scheduled"

echo "[3/4] Running one test now…"
launchctl start com.freedomoffers.weekly-bottleneck
sleep 6

echo "[4/4] Status:"
launchctl list | grep freedomoffers || echo "   (not listed yet — see docs/bottleneck/launchd.err.log)"
if [ -f docs/bottleneck/latest.md ]; then
  echo "   ✓ report ready: $REPO/docs/bottleneck/latest.md"
else
  echo "   ! no report yet — check docs/bottleneck/cron.log"
fi
echo "Done. It will now run automatically every Friday at 8:00am."
