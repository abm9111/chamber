#!/bin/sh
# Collect one day's Chamber facts into a dated file.
#
# The analysis half of the daily report is written by a person or an agent
# reading this file. This half only has to be *true* and to still exist
# tomorrow, which is why it is a shell script on a schedule rather than
# something that depends on any session being alive.
#
# Every number here comes from a command. Nothing is estimated, and a failing
# command prints its failure rather than being skipped — a missing line and a
# zero line mean very different things, and a report that cannot tell them
# apart is not worth reading.
#
# Exit code is deliberately 0 even when checks fail: this is a recorder, not a
# gate. `chamber verify` is the gate, and it runs separately at 08:30.
#
# Two checkouts are involved and they are not interchangeable. The Drift,
# Corpus and Ledger sections run the release checkout that `chamber pin <tag>`
# keeps, the same code the 08:30 job ran, so the report describes what actually
# checked the evidence. The Ledger opens the live database, and opening it
# applies the schema of the code that opens it, so that code must be a release.
# The Gates and Repository sections describe the development checkout (REPO) on
# purpose: they report on the work in progress.

set -u

REPO="${CHAMBER_REPO:-$HOME/Projects/chamber}"
RELEASE_DIR="$HOME/.local/share/chamber-release"
RELEASE_BIN="$RELEASE_DIR/bin/chamber.js"
RELEASE_MISSING="release checkout missing: run chamber pin <tag>"
# Exported because the inline node script below reads it from the environment.
# It is single-quoted there so the shell leaves it alone, which means an
# unexported RELEASE_DIR resolves to `undefined` and the import fails with
# ERR_MODULE_NOT_FOUND — the whole Ledger section replaced by a stack trace.
export RELEASE_DIR
OUT_DIR="${CHAMBER_REPORT_DIR:-$HOME/Library/Logs/chamber-daily}"
mkdir -p "$OUT_DIR"
OUT="$OUT_DIR/$(date '+%Y-%m-%d').md"

# Measured separately, never as `cmd | tail; echo $?` — that reports tail's
# exit status, not the command's. This mistake has been made twice in this
# project and both times inverted the result being recorded.
probe_exit() {
  # $1 = probe filename, $2… = leading env assignments
  _p="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    env "$@" timeout 150 node --experimental-strip-types "$REPO/probes/$_p" >/dev/null 2>&1
  elif command -v gtimeout >/dev/null 2>&1; then
    env "$@" gtimeout 150 node --experimental-strip-types "$REPO/probes/$_p" >/dev/null 2>&1
  else
    env "$@" node --experimental-strip-types "$REPO/probes/$_p" >/dev/null 2>&1
  fi
  echo "$?"
}

{
  echo "# Chamber — $(date '+%A %d %B %Y')"
  echo
  echo "_Collected $(date '+%H:%M %Z') by scripts/daily-snapshot.sh_"
  echo

  echo "## Drift"
  echo
  # Name the release that produced Drift and Corpus: `chamber pin` can move the
  # checkout between two runs. --git-dir pins git to this checkout, so neither an
  # inherited GIT_DIR nor a repository that contains $HOME can answer instead.
  if [ ! -f "$RELEASE_BIN" ]; then
    release_id="none"
  elif [ -d "$RELEASE_DIR/.git" ]; then
    release_id=$(git --git-dir="$RELEASE_DIR/.git" describe --tags --always 2>/dev/null) || release_id="unknown"
  else
    release_id="unknown"
  fi
  echo "release: $release_id"
  echo
  echo '```'
  # One run, and its exit status captured on the very next line: `$?` after a
  # pipeline or after an `echo` is the status of tail or of echo, not of verify.
  if [ -f "$RELEASE_BIN" ]; then
    verify_out=$(node "$RELEASE_BIN" verify 2>&1)
    verify_rc=$?
    printf '%s\n' "$verify_out" | tail -30
  else
    verify_rc="n/a"
    echo "$RELEASE_MISSING"
  fi
  echo '```'
  echo
  echo "verify exit code: $verify_rc"
  echo
  echo "### The 08:30 scheduled run"
  echo
  if [ -f "$HOME/Library/Logs/chamber-verify.log" ]; then
    echo '```'
    # Last run only (the log is appended to forever), and within it only the
    # lines that answer a question. `chamber ingest` prints hundreds of
    # skipped-entry lines — dotted files, unsupported extensions — which are
    # correct behaviour and pure noise here. Showing them buried the verify
    # verdict 25 lines deep on the first run of this script.
    awk '/^=== chamber /{buf=""} {buf=buf $0 "\n"} END{printf "%s", buf}' \
      "$HOME/Library/Logs/chamber-verify.log" \
      | grep -E '^=== |^  database|belief\(s\) checked|pins verified|hash_mismatch|not_found|ingest FAILED|^ingested' \
      | tail -20
    echo '```'
  else
    echo "**The scheduled job has never written a log.** A scheduler that"
    echo "silently stopped looks identical to a clean result, so this line"
    echo "matters: check \`launchctl list | grep chamber\`."
  fi
  echo

  echo "## Corpus"
  echo
  echo '```'
  if [ -f "$RELEASE_BIN" ]; then
    node "$RELEASE_BIN" corpus 2>&1 | head -30
  else
    echo "$RELEASE_MISSING"
  fi
  echo '```'
  echo

  echo "## Ledger"
  echo
  echo '```'
  # The release checkout's code, as for Drift and Corpus. Opening the database
  # applies the schema of the code that opens it (src/db.ts, applySchemas), so
  # the live file must only ever meet code it already belongs to, never the
  # branch that happens to be checked out at 10:07.
  if [ -f "$RELEASE_BIN" ]; then
    node --experimental-strip-types --input-type=module -e '
      const { openChamberDb } = await import(process.env.RELEASE_DIR + "/src/db.ts");
      const dbFile = (process.env.CHAMBER_DB && process.env.CHAMBER_DB.trim()) || (process.env.HOME + "/.local/share/chamber/chamber.sqlite");
      const db = openChamberDb(dbFile);
      const one = (label, sql, ...p) => {
        try { console.log(label.padEnd(26) + db.prepare(sql).get(...p).c); }
        catch (e) { console.log(label.padEnd(26) + "ERROR: " + e.message); }
      };
      const since = new Date(Date.now() - 864e5).toISOString();
      one("beliefs (total)",        "SELECT COUNT(*) c FROM belief");
      one("beliefs (24h)",          "SELECT COUNT(*) c FROM belief WHERE created_at > ?", since);
      one("open citation debt",     "SELECT COUNT(*) c FROM citation_debt WHERE status IN (?,?)", "pending", "proposed_paid");
      one("pending writes",         "SELECT COUNT(*) c FROM pending_write WHERE status = ?", "pending");
      one("audit events (24h)",     "SELECT COUNT(*) c FROM audit_event WHERE created_at > ?", since);
      one("gate events (24h)",      "SELECT COUNT(*) c FROM gate_event WHERE created_at > ?", since);
      one("sessions (24h)",         "SELECT COUNT(*) c FROM session WHERE started_at > ?", since);
      try {
        const { verifyAuditChain } = await import(process.env.RELEASE_DIR + "/src/audit.ts");
        console.log("audit chain".padEnd(26) + JSON.stringify(verifyAuditChain(db)));
      } catch (e) { console.log("audit chain".padEnd(26) + "ERROR: " + e.message); }
    ' 2>&1
  else
    echo "$RELEASE_MISSING"
  fi
  echo '```'
  echo

  echo "## Gates"
  echo
  cd "$REPO" 2>/dev/null || exit 0
  echo '```'
  test_out=$(npm run test 2>&1)
  test_rc=$?
  printf '%s\n' "$test_out" | tail -2
  echo "test exit code: $test_rc"
  if [ -x ./node_modules/.bin/tsc ]; then
    tsc_out=$(./node_modules/.bin/tsc --noEmit 2>&1)
    tsc_rc=$?
  else
    tsc_out=$(npx tsc --noEmit 2>&1)
    tsc_rc=$?
  fi
  tsc_errs=$(printf '%s\n' "$tsc_out" | grep -c "error TS" || true)
  echo "typecheck exit code: $tsc_rc (errors: $tsc_errs)"
  echo
  echo "probe exit codes (0 = the defect it asserts is absent):"
  echo "  gate_audit            $(probe_exit gate_audit.ts)"
  echo "  pin_bypass            $(probe_exit pin_bypass.ts)"
  echo "  verify_partial_drift  $(probe_exit verify_partial_drift.ts)"
  echo "  verify_relocation     $(probe_exit verify_relocation_exit.ts)"
  echo "  backtest_orphan_sweep $(probe_exit backtest_orphan_sweep.ts)"
  echo "  debt_paraphrase       $(probe_exit debt_paraphrase.ts)"
  echo "  claim_support         $(probe_exit claim_support.ts)"
  echo "  check_declared_notes  $(probe_exit check_declared_notes.ts)"
  echo "  harness_decl_guards   $(probe_exit harness_declaration_guards.ts)"
  echo "  minilm_session        $(probe_exit minilm_session.ts)"
  echo "  sandbox_escape        $(probe_exit sandbox_escape.ts CHAMBER_SANDBOX_REQUIRED=1)"
  echo '```'
  echo

  echo "## Repository"
  echo
  echo '```'
  echo "HEAD:     $(git -C "$REPO" rev-parse --short HEAD) on $(git -C "$REPO" rev-parse --abbrev-ref HEAD)"
  echo "unpushed: $(git -C "$REPO" rev-list --count '@{u}..HEAD' 2>/dev/null || echo 'no upstream')"
  echo "dirty:    $(git -C "$REPO" status --porcelain | wc -l | tr -d ' ') file(s)"
  echo
  echo "commits in the last 24h:"
  git -C "$REPO" log --since="24 hours ago" --oneline || echo "  (none)"
  echo '```'
} > "$OUT" 2>&1

echo "wrote $OUT"
