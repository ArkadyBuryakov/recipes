#!/usr/bin/env bash
# Failing test names from the logs the `test` job tees (check.log, integration.log, e2e.log), for the Telegram
# report. Step outcomes come in as CHECK, INTEGRATION and E2E. Never fails: a missing match is not an error.
set -uo pipefail

pick() { grep -E "$2" "$1" 2>/dev/null | sed -E 's/^[[:space:]]+//; s/ [([][0-9.]+m?s[])]$//; s/^(✘)[[:space:]]+[0-9]+[[:space:]]+/\1 /' | sort -u | head -8 | cut -c1-180; }

any=
if [[ "${CHECK:-}" == failure ]]; then
  any=1; echo "Fast checks (format, lint, types, unit):"
  pick check.log '\(fail\)|error TS[0-9]+|^[[:space:]]*×'
fi
if [[ "${INTEGRATION:-}" == failure ]]; then
  any=1; echo "Integration:"
  pick integration.log '\(fail\)'
fi
if [[ "${E2E:-}" == failure ]]; then
  any=1; echo "End-to-end:"
  pick e2e.log '✘'
fi
[[ -n "$any" ]] || echo "Setup failed before the tests ran (install, database or browser)."
exit 0
