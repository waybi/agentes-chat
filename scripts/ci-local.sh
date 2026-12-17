#!/usr/bin/env bash
# Every check of .github/workflows/ci.yml that runs without Docker, in the same order, on this checkout.
# Prints a PASS/FAIL table and exits non-zero if any step fails; each step's output is in the log it names.
# The image boot (CI's compose job) needs Docker and is not run here.
#
# Usage:
#   bun run ci:local                       full local CI (the original mode)
#   bun run ci:card                        changed-files gate (same as: bash scripts/ci-local.sh --changed)
#   bash scripts/ci-local.sh --changed [--full-history]
#   bash scripts/ci-local.sh --full-history
#
# Options:
#   --changed       run install, lint on the changed files, shellcheck, UI checks/counters, check:boundaries,
#                   incremental gitleaks and typecheck/tests/geometry for the packages, apps and screens touched by
#                   the diff from origin/main's merge base (committed, staged, unstaged and untracked files). Captured
#                   screens over 120 KB (long conversations) are left out of the geometry subset and named in the
#                   table; the full ci:local run measures them.
#   --full-history  secret scan scans all of HEAD even on a branch; on main, without origin/main or with this flag
#                   the full history HEAD is scanned. Otherwise a branch scans $(git merge-base HEAD origin/main)..HEAD.
#
# Environment:
#   CI_WORKERS       workers passed to `bun test --parallel` (default 2 on a machine with <= 16 GB RAM, otherwise
#                    3/4 of the cores as before).
#   BUN_TEST_TIMEOUT timeout in ms passed as `bun test --timeout` (Bun does not read this env var itself; default
#                    15000 on <= 16 GB RAM, otherwise Bun's own 5000).
set -u

changed_mode=0
full_history=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --changed) changed_mode=1 ;;
    --full-history) full_history=1 ;;
    -h|--help)
      sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "ci-local: unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

cd "$(dirname "$0")/.." || exit 2
# Desktop shells (Routa, the Mac apps) export NO_PROXY; runner tests expect the clean env CI has.
unset NO_PROXY no_proxy
log=$(mktemp "${TMPDIR:-/tmp}/agentes-ci-local.XXXXXX")
export CI=true
results=()
failed=0

step() {
  local name=$1 command=$2
  printf '\n=== %s\n' "$name" >>"$log"
  local t0=$SECONDS
  if (eval "$command") >>"$log" 2>&1; then
    results+=("PASS  $name ($((SECONDS - t0))s)")
  else
    results+=("FAIL  $name ($((SECONDS - t0))s)")
    failed=1
  fi
}

skip() {
  local name=$1 reason=$2
  results+=("SKIP  $name ($reason)")
}

need() {
  command -v "$1" >/dev/null || { echo "missing: $1 ($2)" >&2; exit 2; }
}

need bun "https://bun.sh"
need shellcheck "brew install shellcheck, or apt-get install shellcheck"
need gitleaks "brew install gitleaks, or https://github.com/gitleaks/gitleaks/releases"

# ---- resource defaults (centralized here, overridable by environment) --------------------------------------------

cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 1)
mem_bytes=0
if mem=$(sysctl -n hw.memsize 2>/dev/null) && [ -n "$mem" ]; then
  mem_bytes=$mem
elif [ -r /proc/meminfo ]; then
  mem_bytes=$(awk '/^MemTotal:/ { printf "%d", $2 * 1024 }' /proc/meminfo)
fi
case "$mem_bytes" in
  ''|*[!0-9]*) mem_bytes=0 ;;
esac
low_mem=0
if [ "$mem_bytes" -gt 0 ] && [ "$mem_bytes" -le 17179869184 ]; then
  low_mem=1
fi
if [ -z "${CI_WORKERS:-}" ]; then
  if [ "$low_mem" -eq 1 ]; then
    CI_WORKERS=2
  else
    CI_WORKERS=$((cores * 3 / 4))
    [ "$CI_WORKERS" -ge 1 ] || CI_WORKERS=1
  fi
fi
if [ -z "${BUN_TEST_TIMEOUT:-}" ]; then
  if [ "$low_mem" -eq 1 ]; then
    BUN_TEST_TIMEOUT=15000
  else
    BUN_TEST_TIMEOUT=5000
  fi
fi
case "$CI_WORKERS" in
  ''|*[!0-9]*) echo "ci-local: CI_WORKERS must be a positive whole number: $CI_WORKERS" >&2; exit 2 ;;
esac
[ "$CI_WORKERS" -ge 1 ] || { echo "ci-local: CI_WORKERS must be at least 1" >&2; exit 2; }
case "$BUN_TEST_TIMEOUT" in
  ''|*[!0-9]*) echo "ci-local: BUN_TEST_TIMEOUT must be a positive whole number of ms: $BUN_TEST_TIMEOUT" >&2; exit 2 ;;
esac

# Secret scan range: main, no origin/main or --full-history scan all of HEAD; a branch scans what it adds to main.
secret_log_opts() {
  local branch base head
  if [ "$full_history" -eq 1 ]; then
    printf 'HEAD\n'
    return 0
  fi
  branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)
  if [ "$branch" = "main" ]; then
    printf 'HEAD\n'
    return 0
  fi
  if ! git rev-parse --verify --quiet origin/main >/dev/null 2>&1; then
    printf 'HEAD\n'
    return 0
  fi
  base=$(git merge-base HEAD origin/main 2>/dev/null || true)
  if [ -z "$base" ]; then
    printf 'HEAD\n'
    return 0
  fi
  head=$(git rev-parse HEAD 2>/dev/null || true)
  if [ "$base" = "$head" ]; then
    # An empty range: gitleaks scans 0 commits and exits 0, so no new commits are a clean pass.
    printf '%s..%s\n' "$base" "$head"
  else
    printf '%s..HEAD\n' "$base"
  fi
}

ui_counters_base() {
  local base
  base=$(git merge-base HEAD origin/main 2>/dev/null || true)
  if [ -z "$base" ]; then
    base=$(git rev-parse HEAD 2>/dev/null || true)
  fi
  printf '%s\n' "$base"
}

full_mode() {
  echo "local CI on $(git rev-parse --short HEAD), log: $log"
  step "install" "bun install --frozen-lockfile"
  step "lint and format" "bun run lint"
  step "shell scripts" "shellcheck install.sh deploy/*.sh deploy/backup/*.sh scripts/*.sh"
  step "boundaries check's own test" "bun test scripts/check-boundaries.test.ts"
  step "geometry check's own test" "bun test scripts/geometry/check.test.ts"
  step "UI check's own test" "bun test scripts/ui-check.test.ts scripts/ui-counters.test.ts"
  # CI counts a pull request against main as it sits on it; here, against where this branch left origin/main.
  step "UI counters" "bun scripts/ui-counters.ts --base \"$(ui_counters_base)\""
  step "dependency licenses" "bun test scripts/check-licenses.test.ts && bun run check:licenses"
  step "typecheck" "bun run typecheck"
  step "build web and server" "bun run build"
  # A drift check that finds a difference leaves the generated files behind; they are removed so the tree stays as it was.
  step "migrations up to date with the schema" \
    "bun run db:generate ci-drift-check < /dev/null; s=\$(git status --porcelain -- packages/db/migrations); echo \"\$s\"; if [ -n \"\$s\" ]; then git checkout -- packages/db/migrations; git clean -fdq -- packages/db/migrations; exit 1; fi"
  step "migrations keep the running version working" "bun test scripts/check-migrations.test.ts && bun run check:migrations"
  step "deploy and backup scripts" "bun test ./deploy/deploy.test.ts"
  step "QA isolated runner's own test" "bun test --timeout \"$BUN_TEST_TIMEOUT\" scripts/qa-isolated-run.test.ts"
  # Isolate each backend and web file as CI does. A shared process keeps mocks, timers, DOM state
  # and single-use WebAssembly modules (resvg) alive across files. Leave some CPU for the rest of the machine.
  step "test backend 1/3" "bun test --parallel=$CI_WORKERS packages/engine/test/[a-m]*.test.ts"
  step "test backend 2/3" "bun test --parallel=$CI_WORKERS packages/engine/test/[!a-m]*.test.ts packages/adapters packages/analytics packages/config packages/db packages/modules packages/providers packages/client packages/i18n packages/tokens packages/setup packages/live"
  # The runner fixtures define their own remotes. A machine-wide URL rewrite changes what Git reports to them.
  step "test backend 3/3" "GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null bun test --parallel=$CI_WORKERS apps/server"
  geometry=$(mktemp -d "${TMPDIR:-/tmp}/agentes-geometry.XXXXXX")
  # Each web test file in a process of its own, with CI's workers (three for every four cores, or 2 on <= 16 GB).
  # In one process, files that leave timers, mocks or DOM state behind fail the files after them.
  step "test web and design system" "GEOMETRY_OUT=$geometry bun test --parallel=$CI_WORKERS --timeout $BUN_TEST_TIMEOUT --preload ./scripts/geometry/capture.ts apps/web packages/ui"
  step "geometry" "bun run check:geometry $geometry --text-size xs,xl"
  rm -rf "$geometry"
  step "test new event dialog alone" "RUN_NEW_EVENT=1 bun test --timeout 20000 apps/web/test/new-event.test.tsx"
  # As in test-apps, the desktop reach picker waits for several two-second polls.
  step "test phone and desktop apps" "bun test --timeout 20000 apps/web/test/text-pin-ratchet.test.ts apps/mobile/test apps/desktop/test"
  # This branch's history: other local branches' commits are theirs to scan.
  step "secret scan" "gitleaks git --config .gitleaks.toml --log-opts=$(secret_log_opts) --no-banner --redact --exit-code 1 ."
  step "boundaries" "bun run check:boundaries"
}

# ---- changed-files mode ------------------------------------------------------------------------------------------

add_typecheck() {
  local dir=$1 d
  for d in "${typecheck_dirs[@]+"${typecheck_dirs[@]}"}"; do
    if [ "$d" = "$dir" ]; then return 0; fi
  done
  typecheck_dirs+=("$dir")
}

add_test_target() {
  local target=$1 t
  [ -n "$target" ] || return 0
  [ -e "$target" ] || return 0
  for t in "${test_targets[@]+"${test_targets[@]}"}"; do
    if [ "$t" = "$target" ]; then return 0; fi
  done
  test_targets+=("$target")
}

add_web_test() {
  local target=$1 t
  [ -n "$target" ] || return 0
  [ -f "$target" ] || return 0
  for t in "${web_tests[@]+"${web_tests[@]}"}"; do
    if [ "$t" = "$target" ]; then return 0; fi
  done
  web_tests+=("$target")
}

is_test_file() {
  case "$1" in
    *.test.ts|*.test.tsx|*.test.js|*.test.jsx) return 0 ;;
  esac
  return 1
}

test_count_in() {
  find "$1" -type f \( -name '*.test.ts' -o -name '*.test.tsx' -o -name '*.test.js' -o -name '*.test.jsx' \) -not -path '*/node_modules/*' 2>/dev/null | wc -l | tr -d ' '
}

# Adds the changed source file's related tests. The mapping is readable and conservative:
#   * the same basename's test file (session-gc.ts -> session-gc.test.ts),
#   * for web sources, test files naming the relative path (also below src/ for the @/ alias, so
#     src/components/StopRun.tsx maps to stop-run.test.tsx through its `@/components/StopRun` import).
# Small packages (<= 25 test files) run the whole package instead. "test" targets go to bun test; "web" targets
# get the geometry capture preload.
add_source_tests() {
  local scope=$1 rel=$2 file=$3 kind=$4 base noext t stripped found=0
  base=$(basename "$file")
  base=${base%.*}
  if [ "$kind" = "web" ]; then
    while IFS= read -r t; do
      [ -n "$t" ] || continue
      add_web_test "$t"
      found=1
    done < <(find "$scope" -type f \( -name "$base.test.ts" -o -name "$base.test.tsx" -o -name "$base.test.js" -o -name "$base.test.jsx" \) -not -path '*/node_modules/*' 2>/dev/null)
  else
    while IFS= read -r t; do
      [ -n "$t" ] || continue
      add_test_target "$t"
      found=1
    done < <(find "$scope" -type f \( -name "$base.test.ts" -o -name "$base.test.tsx" -o -name "$base.test.js" -o -name "$base.test.jsx" \) -not -path '*/node_modules/*' 2>/dev/null)
  fi

  if [ "$kind" = "web" ]; then
    noext=${rel%.*}
    while IFS= read -r t; do
      [ -n "$t" ] || continue
      add_web_test "$t"
      found=1
    done < <(grep -rl --include='*.test.ts' --include='*.test.tsx' --exclude-dir=node_modules --exclude-dir=dist -F -- "$noext" "$scope" 2>/dev/null)
    case "$noext" in
      src/*)
        stripped=${noext#src/}
        while IFS= read -r t; do
          [ -n "$t" ] || continue
          add_web_test "$t"
          found=1
        done < <(grep -rl --include='*.test.ts' --include='*.test.tsx' --exclude-dir=node_modules --exclude-dir=dist -F -- "$stripped" "$scope" 2>/dev/null)
        ;;
    esac
  fi

  if [ "$found" -eq 0 ]; then
    if [ -n "$unmapped_notes" ]; then
      unmapped_notes="$unmapped_notes, $file"
    else
      unmapped_notes=$file
    fi
  fi
}

add_package_typechecks() {
  local pkgdir=$1 pkgname other
  add_typecheck "$pkgdir"
  pkgname=$(sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$pkgdir/package.json" 2>/dev/null | head -n 1)
  [ -n "$pkgname" ] || return 0
  for other in packages/* apps/*; do
    [ -d "$other" ] || continue
    if [ "$other" = "$pkgdir" ]; then continue; fi
    if grep -q "\"$pkgname\"" "$other/package.json" 2>/dev/null; then
      add_typecheck "$other"
    fi
  done
}

# Shared UI and web shell files fan out to every screen: fall back to the full web capture + geometry run.
is_web_shared() {
  case "$1" in
    packages/ui/*) return 0 ;;
    apps/web/src/styles.css|apps/web/src/layout.css|apps/web/src/responsive.css|apps/web/src/desktop.css)
      return 0
      ;;
    apps/web/src/over-pages.css|apps/web/src/fonts.css|apps/web/src/fonts/*|apps/web/src/main.tsx)
      return 0
      ;;
    apps/web/src/app/*|apps/web/src/routes/*|apps/web/src/hooks/*|apps/web/src/lib/*)
      return 0
      ;;
    apps/web/package.json|apps/web/tsconfig*.json|apps/web/vite.config.*|apps/web/index.html)
      return 0
      ;;
  esac
  return 1
}

changed_mode() {
  local base f pkgdir pkgrest rel scope tests ui_base range geometry lint_cmd d t web_cmd typecheck_cmd
  local geometry_selftest=0 web_full=0 typecheck_all=0
  local -a changed_files=() typecheck_dirs=() test_targets=() web_tests=() lint_files=() test_files=() shell_files=()
  unmapped_notes=""

  base=$(git merge-base HEAD origin/main 2>/dev/null || true)
  if [ -z "$base" ]; then
    base=$(git rev-parse HEAD 2>/dev/null || true)
  fi
  [ -n "$base" ] || base=HEAD
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    changed_files+=("$f")
  done < <({ git diff --name-only "$base" -- 2>/dev/null; git ls-files --others --exclude-standard 2>/dev/null; } | sort -u)

  echo "changed CI on $(git rev-parse --short HEAD) against $(git rev-parse --short "$base"), log: $log"

  for f in "${changed_files[@]+"${changed_files[@]}"}"; do
    case "$f" in
      package.json|bun.lock|bunfig.toml|tsconfig*.json|.env.example|.github/workflows/ci.yml)
        typecheck_all=1
        ;;
      deploy/*)
        add_test_target deploy/deploy.test.ts
        ;;
      packages/*)
        pkgrest=${f#*/}
        pkgdir="packages/${pkgrest%%/*}"
        rel=${f#"$pkgdir"/}
        if [ "$pkgdir" = "packages/ui" ]; then
          is_web_shared "$f" && web_full=1
          add_package_typechecks "$pkgdir"
          continue
        fi
        add_package_typechecks "$pkgdir"
        tests=$(test_count_in "$pkgdir")
        if [ "$tests" -le 25 ]; then
          add_test_target "$pkgdir"
        elif is_test_file "$f"; then
          add_test_target "$f"
        else
          add_source_tests "$pkgdir" "$rel" "$f" test
        fi
        ;;
      apps/server/*)
        add_typecheck apps/server
        tests=$(test_count_in apps/server)
        if [ "$tests" -le 25 ]; then
          add_test_target apps/server
        elif is_test_file "$f"; then
          add_test_target "$f"
        else
          add_source_tests apps/server "${f#apps/server/}" "$f" test
        fi
        ;;
      apps/web/*)
        add_typecheck apps/web
        if is_web_shared "$f"; then
          web_full=1
        elif is_test_file "$f"; then
          add_web_test "$f"
        else
          add_source_tests apps/web "${f#apps/web/}" "$f" web
        fi
        ;;
      apps/mobile/*|apps/desktop/*)
        case "$f" in
          apps/mobile/*) scope=apps/mobile ;;
          *) scope=apps/desktop ;;
        esac
        add_typecheck "$scope"
        tests=$(test_count_in "$scope")
        if [ "$tests" -le 25 ]; then
          add_test_target "$scope"
        elif is_test_file "$f"; then
          add_test_target "$f"
        else
          add_source_tests "$scope" "${f#"$scope"/}" "$f" test
        fi
        ;;
      scripts/*)
        case "$f" in
          scripts/geometry/*)
            geometry_selftest=1
            add_test_target scripts/geometry/check.test.ts
            ;;
          scripts/ui-check.ts|scripts/ui-check.test.ts|scripts/ui-counters.ts|scripts/ui-counters.test.ts)
            ;;
          scripts/check-boundaries.ts|scripts/check-boundaries.test.ts)
            add_test_target scripts/check-boundaries.test.ts
            ;;
          scripts/qa-isolated-run.sh|scripts/qa-isolated-run.test.ts)
            add_test_target scripts/qa-isolated-run.test.ts
            ;;
          scripts/*.test.ts)
            add_test_target "$f"
            ;;
          scripts/*)
            t=$(basename "$f")
            t=${t%.*}
            if [ -f "scripts/$t.test.ts" ]; then add_test_target "scripts/$t.test.ts"; fi
            ;;
        esac
        ;;
      Dockerfile|.dockerignore|docker-compose*.yml)
        add_test_target deploy/deploy.test.ts
        ;;
      docs/*) ;;
      *.md|LICENSE) ;;
      *)
        typecheck_all=1
        ;;
    esac
  done

  for f in "${changed_files[@]+"${changed_files[@]}"}"; do
    [ -f "$f" ] || continue
    case "$f" in
      *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.json|*.jsonc|*.css) lint_files+=("$f") ;;
      *.sh) shell_files+=("$f") ;;
    esac
  done
  # The gate's own scripts are checked on every card; only changed shell scripts besides them are checked, so an
  # unrelated pre-existing warning in another script does not fail this card.
  lint_cmd="shellcheck"
  shell_checked=" "
  for f in "${shell_files[@]+"${shell_files[@]}"}" scripts/ci-local.sh scripts/qa-isolated-run.sh; do
    [ -f "$f" ] || continue
    case "$shell_checked" in
      *" $f "*) continue ;;
    esac
    shell_checked="$shell_checked$f "
    lint_cmd="$lint_cmd \"$f\""
  done
  if [ "$lint_cmd" != "shellcheck" ]; then
    step "shell scripts" "$lint_cmd"
  else
    skip "shell scripts" "no changed shell scripts"
  fi

  step "install" "bun install --frozen-lockfile"
  if [ "${#lint_files[@]}" -gt 0 ]; then
    lint_cmd="bunx biome check"
    for f in "${lint_files[@]}"; do
      lint_cmd="$lint_cmd \"$f\""
    done
    step "lint (changed files)" "$lint_cmd"
  else
    skip "lint (changed files)" "no changed lintable files"
  fi
  step "UI check's own test" "bun test scripts/ui-check.test.ts scripts/ui-counters.test.ts"
  ui_base=$(ui_counters_base)
  step "UI counters" "bun scripts/ui-counters.ts --base \"$ui_base\""
  if [ "$typecheck_all" -eq 1 ]; then
    step "typecheck" "bun run typecheck"
  elif [ "${#typecheck_dirs[@]}" -gt 0 ]; then
    typecheck_cmd=""
    for d in "${typecheck_dirs[@]}"; do
      if [ -n "$typecheck_cmd" ]; then typecheck_cmd="$typecheck_cmd && "; fi
      typecheck_cmd="${typecheck_cmd}(cd \"$d\" && bun run typecheck)"
    done
    step "typecheck (${typecheck_dirs[*]})" "$typecheck_cmd"
  else
    skip "typecheck" "no changed package or app requires a typecheck"
  fi

  if [ "${#test_targets[@]}" -gt 0 ]; then
    for t in "${test_targets[@]}"; do
      if [ -d "$t" ]; then
        step "test $t" "bun test --parallel=\"$CI_WORKERS\" --timeout \"$BUN_TEST_TIMEOUT\" \"$t\""
      else
        test_files+=("$t")
      fi
    done
    if [ "${#test_files[@]}" -gt 0 ]; then
      lint_cmd="bun test --parallel=\"$CI_WORKERS\" --timeout \"$BUN_TEST_TIMEOUT\""
      for f in "${test_files[@]}"; do
        lint_cmd="$lint_cmd \"$f\""
      done
      step "test affected files (${#test_files[@]})" "$lint_cmd"
    fi
  else
    skip "affected unit tests" "no changed source or test maps to a unit test"
  fi

  geometry=""
  if [ "$web_full" -eq 1 ]; then
    geometry=$(mktemp -d "${TMPDIR:-/tmp}/agentes-geometry.XXXXXX")
    step "test web and design system" "GEOMETRY_OUT=$geometry bun test --parallel=$CI_WORKERS --timeout $BUN_TEST_TIMEOUT --preload ./scripts/geometry/capture.ts apps/web packages/ui"
    step "geometry" "bun run check:geometry $geometry --text-size xs,xl"
  elif [ "${#web_tests[@]}" -gt 0 ]; then
    geometry=$(mktemp -d "${TMPDIR:-/tmp}/agentes-geometry.XXXXXX")
    web_cmd="GEOMETRY_OUT=$geometry bun test --parallel=$CI_WORKERS --timeout $BUN_TEST_TIMEOUT --preload ./scripts/geometry/capture.ts"
    for f in "${web_tests[@]}"; do
      web_cmd="$web_cmd \"$f\""
    done
    step "test web affected (${#web_tests[@]} files) + capture" "$web_cmd"
    # A card gate stays within minutes: the stress tests' giant screens (long sessions, hundreds of messages) take many
    # minutes each in Chromium. They are skipped here, listed in the table, and measured by the full ci:local run.
    max_screen=120000
    kept=0
    dropped=0
    for f in "$geometry"/*.html; do
      [ -f "$f" ] || continue
      bytes=$(wc -c <"$f" | tr -d ' ')
      if [ "$bytes" -gt "$max_screen" ]; then
        rm -f "$f"
        dropped=$((dropped + 1))
      else
        kept=$((kept + 1))
      fi
    done
    if [ "$kept" -gt 0 ]; then
      step "geometry (affected screens)" "GEOMETRY_MIN_STATES=1 bun run check:geometry $geometry --text-size xs,xl"
    else
      skip "geometry (affected screens)" "no captured screen under ${max_screen} bytes"
    fi
    if [ "$dropped" -gt 0 ]; then
      skip "geometry stress screens" "$dropped captured screens over ${max_screen} bytes; full ci:local covers them"
    fi
  else
    skip "test web and geometry" "no changed web/UI tests or shared web source"
  fi
  if [ "$geometry_selftest" -eq 1 ] && [ -z "$geometry" ]; then
    geometry=$(mktemp -d "${TMPDIR:-/tmp}/agentes-geometry.XXXXXX")
    step "geometry self-test" "GEOMETRY_MIN_STATES=0 bun run check:geometry $geometry"
  fi
  if [ -n "$geometry" ]; then rm -rf "$geometry"; fi
  if [ -n "$unmapped_notes" ]; then
    skip "tests for unmapped changed files" "no referencing test found for: $unmapped_notes"
  fi

  range=$(secret_log_opts)
  step "secret scan" "gitleaks git --config .gitleaks.toml --log-opts=$range --no-banner --redact --exit-code 1 ."
  step "boundaries" "bun run check:boundaries"
}

if [ "$changed_mode" -eq 1 ]; then
  changed_mode
else
  full_mode
fi

printf '%s\n' "${results[@]}"
echo "log: $log"
exit $failed
