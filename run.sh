set -u
P=/home/jamesgbest/.local/state/factory/jim-at-jibba-breakpoint/97/proof
export BREAKPOINT_USER_DATA=$(mktemp -d /tmp/bp-XXXX); export BREAKPOINT_SOCKET=$BREAKPOINT_USER_DATA/s.sock
BP=$PWD/bin/breakpoint
node /tmp/proof-97/sw-server.mjs > $P/server.log 2>&1 &
sleep 1; PORT=$(grep -o 'PORT [0-9]*' $P/server.log | cut -d' ' -f2); A=http://127.0.0.1:$PORT
echo "origin $A"
PANE1=""
OPEN=$($BP open "$A/" --wait --background --json); echo "$OPEN"
PANE1=$(echo "$OPEN" | node -pe "JSON.parse(require('fs').readFileSync(0)).panes[0]")
for i in 1 2 3 4 5 6 7 8 9 10; do
  node /tmp/proof-97/route.mjs panes.evaluate '{"expression":"!!navigator.serviceWorker.controller"}' | grep -q true && break; sleep 1; done
echo "worker posts to pane $PANE1 only"
echo "controller check:"; node /tmp/proof-97/route.mjs panes.evaluate '{"expression":"String(!!navigator.serviceWorker.controller)"}'
echo "--- CONTROL: no worker fetch pending"
S=$(date +%s%3N); $BP settle --timeout 10000 --json >$P/settle-control.json; echo "exit=$? elapsed=$(( $(date +%s%3N)-S ))ms"
echo "--- TEST: worker starts a 6s fetch of its own, then settle"
node /tmp/proof-97/route.mjs panes.evaluate "{\"pane\":\"$PANE1\",\"expression\":\"navigator.serviceWorker.controller.postMessage('go'), 'posted'\"}"
sleep 0.5
S=$(date +%s%3N); $BP settle --timeout 10000 --json >$P/settle-worker.json; echo "exit=$? elapsed=$(( $(date +%s%3N)-S ))ms"
echo "--- TIMEOUT: second 6s worker fetch, settle --timeout 2000"
node /tmp/proof-97/route.mjs panes.evaluate "{\"pane\":\"$PANE1\",\"expression\":\"navigator.serviceWorker.controller.postMessage('go'), 'posted'\"}"
sleep 0.5
S=$(date +%s%3N); $BP settle --timeout 2000 --json >$P/settle-timeout.json; echo "exit=$? elapsed=$(( $(date +%s%3N)-S ))ms"
sleep 7
echo "--- after worker fetch done"
S=$(date +%s%3N); $BP settle --timeout 10000 --json >/dev/null; echo "exit=$? elapsed=$(( $(date +%s%3N)-S ))ms"
$BP quit; kill %1
