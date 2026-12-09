#!/bin/sh
# .git/hooks/pre-commit
exec 3>&1
error=$(breakpoint assert-clean --since 10m 2>&1 >&3)
status=$?
exec 3>&-
[ -n "$error" ] && printf '%s\n' "$error" >&2
case "$status:$error" in
  3:*) exit 0 ;;                  # Breakpoint is not running
  1:*PROJECT_NOT_OPEN*) exit 0 ;; # it is running with no project open
esac
exit "$status"
