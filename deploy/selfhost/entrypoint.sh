#!/bin/sh
set -eu
umask 077
# Both streams stay private: Prisma diagnostics can contain DSNs, SQL and paths.
diagnostic=$(mktemp "${TMPDIR:-/tmp}/skillhub-migrate.XXXXXXXXXX") || { echo 'SkillHub: stage=migrate category=unknown' >&2; exit 1; }
trap 'rm -f -- "$diagnostic"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if ! node node_modules/prisma/build/index.js migrate deploy >"$diagnostic" 2>&1; then
  category=unknown
  # Emit constants only. Never print a matching line or an arbitrary Pxxxx token.
  if grep -Eq '(^|[^A-Za-z0-9_])EACCES([^A-Za-z0-9_]|$)' "$diagnostic"; then
    category=EACCES
  else
    for code in P1000 P1001 P1002 P1003 P1008 P1009 P1010 P1011 P1012 P1013 P1014 P1015 P1016 P1017 P3000 P3001 P3002 P3003 P3004 P3005 P3006 P3007 P3008 P3009 P3010 P3011 P3012 P3013 P3014 P3015 P3016 P3017 P3018 P3019 P3020 P3021 P3022; do
      if grep -Eq "(^|[^A-Za-z0-9_])$code([^A-Za-z0-9_]|$)" "$diagnostic"; then category=$code; break; fi
    done
  fi
  printf 'SkillHub: stage=migrate category=%s; prisma migrate deploy failed; Server was not started.\n' "$category" >&2
  exit 1
fi
rm -f -- "$diagnostic"
trap - EXIT INT TERM
exec node dist/index.js
