#!/usr/bin/env bash
set -u

if ! mkdir -p "$VITEST_REPORT_DIR"; then
  unset VITEST_REPORT_DIR
  exec node scripts/ci-test-command.mjs "$@"
fi

# An error writing the diagnostic file leaves the test command's status intact.
set +e
node scripts/ci-test-command.mjs "$@" 2>&1 | tee "$VITEST_REPORT_DIR/${1//:/-}.log"
exit "${PIPESTATUS[0]}"
