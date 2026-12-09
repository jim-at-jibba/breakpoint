set -u
ROOT=$PWD; P=$1; A=$2
export BREAKPOINT_USER_DATA=$(cat /tmp/proof-135/ud); export BREAKPOINT_SOCKET=$BREAKPOINT_USER_DATA/s.sock
mkdir -p /tmp/proof-135/bin; ln -sf $ROOT/bin/breakpoint /tmp/proof-135/bin/breakpoint
export PATH=/tmp/proof-135/bin:$PATH
BP=breakpoint
trycommit() { # name hookfile
  R=$(mktemp -d /tmp/proof-135/repo-XXXX); git -C $R init -q; git -C $R config user.email p@x; git -C $R config user.name p
  cp $2 $R/.git/hooks/pre-commit; chmod +x $R/.git/hooks/pre-commit; echo hi > $R/f
  git -C $R add f
  echo "\$ git commit -m 'proof' ($1, hook = $(basename $2))"
  git -C $R commit -m proof 2>&1 | sed 's/^/  | /'; echo "  git commit exit: ${PIPESTATUS[0]}"
  echo "  commits in repo: $(git -C $R rev-list --count HEAD 2>/dev/null || echo 0)"
}
H=/tmp/proof-135
echo "##### 0. app NOT running"
$BP check --no-launch; echo "check exit $?"
trycommit "app closed" $H/cli-check.sh
echo; echo "##### 1. app running, NO project open"
$BP state --background; echo "state exit $?"
sleep 2
$BP state --no-launch; echo "state exit $?"
$BP check; echo "check exit $?"
$BP assert-clean --since 10m; echo "assert-clean exit $?"
for f in cli-check cli-assert-clean guide-check guide-assert-clean; do trycommit "app open, no project" $H/$f.sh; done
echo; echo "##### 2. project open, finding present"
$BP open "$A/layout/overflow" --wait --background; echo "open exit $?"
$BP state --json | head -c 1500; echo
$BP check; echo "check exit $?"
$BP assert-clean --since 10m; echo "assert-clean exit $?"
for f in cli-check cli-assert-clean guide-check guide-assert-clean; do trycommit "project open, finding" $H/$f.sh; done
echo; echo "##### 3. project open, clean page"
$BP open "$A/layout/drawer" --wait --background; echo "open exit $?"
$BP check; echo "check exit $?"
trycommit "project open, clean" $H/cli-check.sh
echo; $BP quit; echo "quit exit $?"
