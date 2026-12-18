#!/usr/bin/env bash
# dev.sh — one command to run the shopping assistant locally.
#   ./dev.sh         start everything (default = up)
#   ./dev.sh test    offline smoke test against a fake LLM (separate test DBs)
#   ./dev.sh stop    stop server + redis + mongodb (never postgres)
#   ./dev.sh status  show what is running
set -uo pipefail
cd "$(dirname "$0")"
RUN=.run; PIDF=$RUN/server.pid; LOGF=$RUN/server.log
mkdir -p "$RUN"
PGBIN="$(brew --prefix postgresql@15 2>/dev/null)/bin"; [ -d "$PGBIN" ] && export PATH="$PGBIN:$PATH"

die()  { echo "ERROR: $*" >&2; exit 1; }
warn() { echo "WARN:  $*" >&2; }
port_open() { nc -z 127.0.0.1 "$1" >/dev/null 2>&1; }
need() { command -v "$1" >/dev/null 2>&1 || die "'$1' not found. $2"; }

prereqs() {
  need node "Install Node 18+ (brew install node)."
  need npm  "Install Node/npm."
  need brew "Install Homebrew."
  need psql "brew install postgresql@15"
  need redis-server "brew install redis"
  brew list mongodb-community >/dev/null 2>&1 || die "mongodb-community missing: brew tap mongodb/brew && brew install mongodb-community"
  port_open 5432 || die "Postgres not running on 127.0.0.1:5432. Start it: brew services run postgresql@15"
  [ -d node_modules ] || npm install --no-audit --no-fund || die "npm install failed"
}

start_service() { # name port
  if port_open "$2"; then echo "  $1 already up on :$2"; return; fi
  brew services run "$1" >/dev/null 2>&1 || die "could not start $1 (brew services run $1)"
  for _ in $(seq 1 30); do port_open "$2" && { echo "  $1 started on :$2"; return; }; sleep 1; done
  die "$1 did not come up on :$2"
}

ensure_dbs() { # <dbname> [ext]
  local u="${PGUSER:-$USER}"
  psql -h 127.0.0.1 -U "$u" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='$1'" | grep -q 1 \
    || psql -h 127.0.0.1 -U "$u" -d postgres -qc "CREATE DATABASE \"$1\"" || die "cannot create db $1"
  if [ "${2:-}" = vector ]; then
    psql -h 127.0.0.1 -U "$u" -d "$1" -qc "SET client_min_messages=warning; CREATE EXTENSION IF NOT EXISTS vector" \
      || die "pgvector extension missing in postgresql@15 (needs the pgvector install)"
  fi
}

server_pid() { [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null && cat "$PIDF"; }

port_from_env() { grep -E '^CHAT_NODE_PORT=' .env.local 2>/dev/null | cut -d= -f2 | tr -d '[:space:]' ; }

cmd_up() {
  prereqs
  echo "Services:"
  start_service redis 6379
  start_service mongodb-community 27017
  if [ ! -f .env.local ]; then
    sed "s/__USER__/$USER/g" .env.example > .env.local && echo "  created .env.local from .env.example"
  fi
  ensure_dbs shopping_db
  ensure_dbs shopping_vectors vector
  echo "Setup (idempotent):"
  timeout_run 90 node scripts/setup.js >"$RUN/setup.log" 2>&1 || { tail -20 "$RUN/setup.log"; die "scripts/setup.js failed (see $RUN/setup.log)"; }
  echo "  ok"
  if p=$(server_pid); then echo "Server already running (pid $p)"; else
    nohup node index.js >"$LOGF" 2>&1 &
    echo $! >"$PIDF"
  fi
  PORT="$(port_from_env)"; PORT="${PORT:-3001}"
  for _ in $(seq 1 30); do curl -sf "http://127.0.0.1:$PORT/health" -o /dev/null -m 3 && break; sleep 1; done
  curl -s "http://127.0.0.1:$PORT/health" -m 3 >/dev/null || { tail -20 "$LOGF"; die "server did not start (see $LOGF)"; }
  if curl -sf -m 2 http://127.0.0.1:11434/api/tags >"$RUN/tags.json" 2>/dev/null; then
    for m in all-minilm qwen2.5; do grep -q "$m" "$RUN/tags.json" || warn "Ollama model '$m' missing: ollama pull ${m/qwen2.5/qwen2.5:1.5b}"; done
  else
    warn "Ollama not running: start it (open -a Ollama / ollama serve), then: ollama pull all-minilm && ollama pull qwen2.5:1.5b"
  fi
  echo; echo "Open:  http://localhost:$PORT/"
  echo "Log:   $LOGF   (stop: ./dev.sh stop)"
}

# portable time cap (no coreutils timeout on macOS)
timeout_run() { local s=$1; shift; "$@" & local p=$!; ( sleep "$s"; kill -9 $p 2>/dev/null ) >/dev/null 2>&1 & local w=$!; wait $p; local r=$?; pkill -P $w 2>/dev/null; kill $w 2>/dev/null; wait $w 2>/dev/null; return $r; }

cmd_test() {
  prereqs
  local started=""
  for s in "redis 6379" "mongodb-community 27017"; do set -- $s; port_open "$2" || started="$started $1"; start_service "$1" "$2"; done
  ensure_dbs shopping_db_test
  ensure_dbs shopping_vectors_test vector
  timeout_run 170 node tests/smoke.js; local rc=$?
  for s in $started; do brew services stop "$s" >/dev/null 2>&1; done   # leave services as we found them
  return $rc
}

cmd_stop() {
  if p=$(server_pid); then kill "$p" 2>/dev/null; sleep 1; kill -9 "$p" 2>/dev/null; echo "server stopped (pid $p)"; else echo "server not running"; fi
  rm -f "$PIDF"
  for s in redis mongodb-community; do brew services stop "$s" >/dev/null 2>&1 && echo "$s stopped"; done
  echo "(postgresql@15 left running on purpose)"
}

cmd_status() {
  PORT="$(port_from_env)"; PORT="${PORT:-3001}"
  if p=$(server_pid); then echo "server:   running (pid $p) http://localhost:$PORT/"; else echo "server:   stopped"; fi
  for s in "postgres 5432" "redis 6379" "mongodb 27017" "ollama 11434"; do set -- $s; port_open "$2" && echo "$1: up (:$2)" || echo "$1: down (:$2)"; done
}

case "${1:-up}" in
  up) cmd_up ;; test) cmd_test ;; stop) cmd_stop ;; status) cmd_status ;;
  *) echo "usage: ./dev.sh [up|test|stop|status]"; exit 2 ;;
esac
