#!/bin/zsh
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
set -a
source "$HOME/.wechat-opencode-bot/env"
set +a

# Cap launchd stdout/stderr logs in place on restart (preserving launchd's open file descriptors).
LOG_DIR="${OWB_DATA_DIR:-$HOME/.wechat-opencode-bot}/logs"
MAX_BYTES=5242880
for f in "$LOG_DIR/bot.out.log" "$LOG_DIR/bot.err.log"; do
  [ -f "$f" ] || continue
  size=$(stat -f %z "$f" 2>/dev/null || wc -c < "$f" 2>/dev/null || echo 0)
  if [ "${size:-0}" -gt "$MAX_BYTES" ]; then
    cp -f "$f" "$f.prev" 2>/dev/null || true
    : > "$f"
  fi
done

cd "$HOME/code/personal/wechat-opencode-bot"
exec node current/dist/main.js --daemon
