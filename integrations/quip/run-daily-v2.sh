#!/bin/bash
# Quip daily runner v2 (VM side) — pilot-runner semantics:
#  1) ensure pilot box running, kill stale pilot
#  2) wait for a box->Quip connectivity window (probe, fail fast SITE_DOWN)
#  3) launch daily detached; poll RESULT + HEARTBEAT (hung -> kill, retry once)
#  4) classify: OK / TRANSIENT (retry once) / SITE_DOWN (exit 3) / APP_ERROR (exit 1)
set -u
HELPER="$HOME/workspace/custom-connectors/custom.instabox/bin/instabox_api.py"
MID="m_agq5issac5rksaetzzfkwln35a"
DATE_UTC=$(date -u +%F)
QUIP_URL="https://app.quip.network/points"

box_exec() { # $1 = cmd, prints inner stdout
  python3 "$HELPER" POST "/v1/machines/$MID/exec" --body "{\"cmd\": $(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$1")}" --timeout 120 2>/dev/null | tail -n +2 | python3 -c 'import sys,json
try:
    d=json.load(sys.stdin); print(d.get("stdout",""))
except Exception:
    pass' 2>/dev/null
}

get_state() {
  python3 "$HELPER" GET "/v1/machines/$MID" 2>/dev/null | tail -n +2 | python3 -c "import sys,json; print(json.load(sys.stdin).get('state','UNKNOWN'))" 2>/dev/null || echo UNKNOWN
}

state=$(get_state)
echo "pilot state: $state"
if [ "$state" != "running" ]; then
  KEY=$(uuidgen 2>/dev/null || echo "quip-daily-$(date +%s)-$RANDOM")
  python3 "$HELPER" POST "/v1/machines/$MID/resume" --header "Idempotency-Key: $KEY" >/dev/null 2>&1
  for _ in $(seq 1 24); do sleep 10; state=$(get_state); [ "$state" = "running" ] && break; done
  echo "pilot state after resume: $state"
  [ "$state" != "running" ] && { echo "PILOT NOT RUNNING, abort"; exit 1; }
fi

attempt=0
while [ $attempt -lt 2 ]; do
  attempt=$((attempt+1))
  echo "=== attempt $attempt ==="
  # kill stale pilot + clean state
  box_exec "pkill -f 'node daily.mjs' 2>/dev/null; sleep 1; cd /data/home/quip-pilot && rm -f daily-run.log daily-$DATE_UTC.json heartbeat.json; echo cleaned" >/dev/null
  # wait for connectivity window from the box (fail fast instead of burning the run)
  echo "probing box->Quip window (need 5 consecutive, up to ~240s in 40s rounds)..."
  win=""
  for _round in 1 2 3 4 5 6; do
    win=$(box_exec "cd /data/home/quip-pilot && timeout 50 node pilot-runner/src/cli.mjs wait-window $QUIP_URL --need 5 --deadline-ms 40000 --interval-ms 3000 2>&1 | tail -2")
    echo "round $_round: $win"
    echo "$win" | grep -q '"ok":true' && break
  done
  if ! echo "$win" | grep -q '"ok":true'; then
    echo "SITE_DOWN_FROM_BOX: no connectivity window; not burning a daily attempt"
    exit 3
  fi
  box_exec "cd /data/home/quip-pilot && PILOT_HEARTBEAT=/data/home/quip-pilot/heartbeat.json nohup node daily.mjs > daily-run.log 2>&1 & echo launched" >/dev/null
  # poll result + heartbeat
  hung=0
  for _ in $(seq 1 60); do
    sleep 10
    out=$(box_exec "cat /data/home/quip-pilot/daily-$DATE_UTC.json 2>/dev/null || echo NOT_READY")
    if echo "$out" | grep -q '"ok"'; then
      echo "$out"
      if echo "$out" | grep -q '"ok": true'; then exit 0; fi
      if echo "$out" | grep -q 'TRANSIENT_NET'; then echo "TRANSIENT_NET: will retry"; break; fi
      echo "APP_ERROR"; exit 1
    fi
    hb_age=$(box_exec "python3 -c \"import os,time; p='/data/home/quip-pilot/heartbeat.json'; print(int(time.time()-os.path.getmtime(p)) if os.path.exists(p) else 9999)\"")
    case "$hb_age" in ''|*[!0-9]*) hb_age=9999;; esac
    if [ "$hb_age" -gt 150 ]; then
      echo "HUNG: heartbeat stale ${hb_age}s; killing pilot"
      box_exec "pkill -f 'node daily.mjs'; tail -8 /data/home/quip-pilot/daily-run.log" 
      hung=1; break
    fi
  done
  if [ $hung -eq 0 ] && ! echo "$out" | grep -q '"ok"'; then
    echo "TIMEOUT waiting for result; last log:"
    box_exec "tail -15 /data/home/quip-pilot/daily-run.log"
  fi
  echo "attempt $attempt failed transiently/hung; retrying once"
done
echo "FAILED after 2 attempts"
exit 1
