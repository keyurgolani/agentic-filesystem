#!/usr/bin/env bash
# Developer tasks.
#   scripts/dev.sh setup    install the git hooks (private-data scan on every commit)
#   scripts/dev.sh check    private-data scan, then every test suite (server, applier, worker, the offline benchmark, hook, runner),
#                           the OpenAPI check, the design tokens (palette, contrast), the icon registry, the CSS lint
#                           and the TypeScript check
#   scripts/dev.sh test     the test suites only
set -euo pipefail
cd "$(dirname "$0")/.."
cmd="${1:-check}"

tests() {
  echo '== server (node --test)'
  # A test that hangs fails after two minutes; a failing run prints its failures, not only the summary.
  local out; out="$(mktemp)"
  if ! (cd server && node --disable-warning=ExperimentalWarning --test --test-reporter=tap --test-timeout=120000 --test-force-exit test/*.mjs) >"$out" 2>&1; then
    grep -E -A24 '^ *not ok ' "$out" | head -n 300; tail -n 8 "$out"; rm -f "$out"; exit 1
  fi
  tail -n 8 "$out"; rm -f "$out"
  echo '== applier (python3 -m unittest)'
  python3 -m unittest discover -s applier/tests 2>&1 >/dev/null | grep -E '^(Ran |OK|FAILED)'
  echo '== worker (python3 -m unittest; the full run is in the worker image)'
  (cd worker && python3 -m unittest discover -s tests 2>&1 >/dev/null | grep -E '^(Ran |OK|FAILED)')
  echo '== benchmark (offline, synthetic; EVAL.md §1 metrics and the hard gates)'
  python3 worker/tests/bench/run.py 2>/dev/null
  echo '== guard hook (python3 -m unittest)'
  python3 -m unittest discover -s .claude/hooks -p 'test_*.py' 2>&1 >/dev/null | grep -E '^(Ran |OK|FAILED)'
  echo '== runner (node --test, fake claude)'
  (cd runner && node --test --test-reporter=tap test/*.test.mjs) | grep -E '^# (tests|pass|fail)'
  echo '== live evaluation (a prompt, skill or routing change needs a live run on the benchmark; AFS_RELEASE=1 enforces it)'
  node scripts/live-eval.mjs
  echo '== openapi (the spec matches the routes)'
  node scripts/gen-openapi.mjs --check
  echo '== web unit (node --test: springs)'
  (cd web && node --experimental-strip-types --disable-warning=ExperimentalWarning --test --test-reporter=tap test/*.test.mts) | grep -E '^# (tests|pass|fail)'
  echo '== design tokens (generated colours in sync, WCAG contrast in both themes)'
  node scripts/palette.mjs --check
  node scripts/contrast.mjs --quiet
  echo '== icons (the generated registry is up to date)'
  node scripts/icons.mjs --check
  echo '== design system CSS (colours, type ramp, radii and elevation come from tokens)'
  node scripts/ui/lint-css.mjs | tail -n 1
  echo '== web (tsc, strict)'
  (cd web && npx tsc --noEmit -p .) && echo 'tsc: ok'
}

case "$cmd" in
  setup)
    git config core.hooksPath scripts/git-hooks
    echo "hooks installed (core.hooksPath=scripts/git-hooks)"
    [ -f .private-words ] || echo "note: add your names, handles and domains to .private-words (untracked), one per line"
    ;;
  check)
    scripts/check-private.sh
    tests
    ;;
  test)
    tests
    ;;
  worker-image-test)
    docker run --rm --entrypoint python "agentic-filesystem-worker:${AFS_TAG:-local}" -m unittest discover -s tests
    ;;
  *)
    echo "usage: scripts/dev.sh setup|check|test|worker-image-test" >&2
    exit 2
    ;;
esac
