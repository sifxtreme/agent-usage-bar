#!/bin/bash
# Copy this Mac's usage snapshots to the laptop, whose menu bar shows them (2026-12-01).
# Since 2026-11-30 Claude Code and Codex run on the Mac Studio, so the snapshots are written here, but the
# menu-bar reader runs on the laptop and reads the laptop's files: it went "6h ago · stale".
# Claude: ~/.claude/usage-bar/usage.json, copied as is. Codex: the reader takes the newest
# ~/.codex/sessions/*/*/*/rollout-*.jsonl, so the last 300 lines of this Mac's newest rollout go to
# ~/.codex/sessions/9999/studio/mirror/rollout-studio.jsonl with its time kept.
# Run every minute by the Cortana job usage-bar-mirror. --dry-run prints what it would copy.
set -u
LAPTOP=${USAGE_BAR_LAPTOP:-laptop}   # the ssh name every Mac shares (~/.ssh/config); the Tailscale name a-ahmed died 2026-12-02
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=5)
snap="$HOME/.claude/usage-bar/usage.json"
roll=$(ls -t "$HOME"/.codex/sessions/*/*/*/rollout-*.jsonl 2>/dev/null | grep -v /9999/ | head -1)
if [ "${1:-}" = "--dry-run" ]; then echo "would copy: $snap ; ${roll:-no codex rollout} -> $LAPTOP"; exit 0; fi
# A sleeping laptop is normal, not a failure (machine-health reports an unreachable Mac): the next run copies.
"${SSH[@]}" "$LAPTOP" true 2>/dev/null; [ $? -eq 255 ] && { echo "laptop unreachable, nothing copied"; exit 0; }
rc=0
[ -f "$snap" ] && { rsync -t -e "${SSH[*]}" "$snap" "$LAPTOP:.claude/usage-bar/usage.json" || rc=1; }
if [ -n "$roll" ]; then
  stamp=$(stat -f %m "$roll")
  tail -n 300 "$roll" | "${SSH[@]}" "$LAPTOP" "d=~/.codex/sessions/9999/studio/mirror; mkdir -p \$d && cat > \$d/rollout-studio.jsonl.tmp && mv \$d/rollout-studio.jsonl.tmp \$d/rollout-studio.jsonl && touch -t \$(date -r $stamp +%Y%m%d%H%M.%S) \$d/rollout-studio.jsonl" || rc=1
fi
exit $rc
