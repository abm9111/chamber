import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { formatErrorChain } from "./error_chain.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

const SCHEMA_FILES = [
  "schema.sql",
  "schema_spend_approvals.sql",
  "schema_approval_workflows.sql",
  "schema_audit.sql",
  "schema_merkle.sql",
  "schema_merkle_inc.sql",
  "schema_vector.sql",
  "schema_memory.sql",
  "schema_faculty.sql",
  "schema_scip.sql",
  "schema_hermes_parity.sql",
  "schema_mcp_oauth.sql",
  "schema_mcp_pin.sql",
  "schema_qm_port.sql",
] as const;

function tableCreateSql(db: DatabaseSync, table: string): string | null {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { sql: string | null } | undefined;
  return row?.sql ?? null;
}

function rebuildWithForeignKeysOff(db: DatabaseSync, fn: () => void): void {
  // PRAGMA foreign_keys only takes effect outside a transaction.
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      fn();
      db.exec("COMMIT;");
    } catch (err) {
      if (db.isTransaction) db.exec("ROLLBACK;");
      throw err;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

function migrateSchemaConstraints(db: DatabaseSync): void {
  const ticketSql = tableCreateSql(db, "re_evaluation_ticket");
  if (ticketSql && /UNIQUE\s*\(\s*belief_id\s*,\s*cause\s*,\s*status\s*\)/i.test(ticketSql)) {
    rebuildWithForeignKeysOff(db, () => {
      db.exec(`
        CREATE TABLE re_evaluation_ticket__new (
          id                TEXT PRIMARY KEY,
          belief_id         TEXT NOT NULL REFERENCES belief(id),
          cause             TEXT NOT NULL
                            CHECK (cause IN (
                              'half_life','defeater','source_expired','aporia_cluster'
                            )),
          status            TEXT NOT NULL DEFAULT 'open'
                            CHECK (status IN ('open','renewed','expired','revised')),
          created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          resolved_at       TEXT,
          resolved_by       TEXT
                            CHECK (resolved_by IS NULL OR resolved_by IN (
                              'agent','epistemology','human'
                            ))
        );
        INSERT INTO re_evaluation_ticket__new
          (id, belief_id, cause, status, created_at, resolved_at, resolved_by)
        SELECT id, belief_id, cause, status, created_at, resolved_at, resolved_by
        FROM re_evaluation_ticket;
        DROP TABLE re_evaluation_ticket;
        ALTER TABLE re_evaluation_ticket__new RENAME TO re_evaluation_ticket;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_one_open
          ON re_evaluation_ticket(belief_id, cause) WHERE status = 'open';
        CREATE INDEX IF NOT EXISTS idx_ticket_open
          ON re_evaluation_ticket(status) WHERE status = 'open';
      `);
      const fk = db.prepare("PRAGMA foreign_key_check(re_evaluation_ticket)").all();
      if (fk.length > 0) {
        throw new Error(`cannot migrate re_evaluation_ticket: ${fk.length} foreign-key violation(s)`);
      }
    });
  }

  const vecSql = tableCreateSql(db, "vector_embedding");
  if (vecSql && !/length\s*\(\s*vector_blob\s*\)\s*=\s*dims\s*\*\s*4/i.test(vecSql)) {
    rebuildWithForeignKeysOff(db, () => {
      db.exec(`
        CREATE TABLE vector_embedding__new (
          document_id       TEXT PRIMARY KEY REFERENCES vector_document(id) ON DELETE CASCADE,
          model             TEXT NOT NULL,
          dims              INTEGER NOT NULL CHECK (dims > 0),
          vector_blob       BLOB NOT NULL CHECK (length(vector_blob) = dims * 4),
          embedded_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO vector_embedding__new
          (document_id, model, dims, vector_blob, embedded_at)
        SELECT document_id, model, dims, vector_blob, embedded_at
        FROM vector_embedding;
        DROP TABLE vector_embedding;
        ALTER TABLE vector_embedding__new RENAME TO vector_embedding;
        CREATE INDEX IF NOT EXISTS idx_vector_emb_model ON vector_embedding(model);
      `);
      const fk = db.prepare("PRAGMA foreign_key_check(vector_embedding)").all();
      if (fk.length > 0) {
        throw new Error(`cannot migrate vector_embedding: ${fk.length} foreign-key violation(s)`);
      }
    });
  }

  const voteSql = tableCreateSql(db, "faculty_vote");
  if (voteSql && !/REFERENCES\s+deliberation\s*\(\s*id\s*\)/i.test(voteSql)) {
    rebuildWithForeignKeysOff(db, () => {
      db.exec(`
        CREATE TABLE faculty_vote__new (
          id                TEXT PRIMARY KEY,
          deliberation_id   TEXT NOT NULL REFERENCES deliberation(id) ON DELETE CASCADE,
          faculty           TEXT NOT NULL
                            CHECK (faculty IN (
                              'mind_consciousness',
                              'epistemology',
                              'applied_ethics',
                              'language_logic',
                              'philosophy_of_tech'
                            )),
          vote              TEXT NOT NULL
                            CHECK (vote IN ('approve','reject','abstain','defer')),
          rationale         TEXT,
          model_family      TEXT,
          created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          UNIQUE (deliberation_id, faculty)
        );
        INSERT INTO faculty_vote__new
          (id, deliberation_id, faculty, vote, rationale, model_family, created_at)
        SELECT id, deliberation_id, faculty, vote, rationale, model_family, created_at
        FROM faculty_vote;
        DROP TABLE faculty_vote;
        ALTER TABLE faculty_vote__new RENAME TO faculty_vote;
        CREATE INDEX IF NOT EXISTS idx_faculty_delib ON faculty_vote(deliberation_id);
      `);
      const fk = db.prepare("PRAGMA foreign_key_check(faculty_vote)").all();
      if (fk.length > 0) {
        throw new Error(`cannot migrate faculty_vote: ${fk.length} orphan row(s) without deliberation`);
      }
    });
  }
}

function applySchemas(db: DatabaseSync): void {
  db.exec("PRAGMA foreign_keys = ON;");
  for (const column of ["pinned_ref", "pinned_root"]) {
    try {
      db.exec(`ALTER TABLE belief_source ADD COLUMN ${column} TEXT`);
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      const alreadyApplied =
        /duplicate column name/i.test(msg) || /no such table/i.test(msg);
      if (!alreadyApplied) throw err;
    }
  }
  for (const file of SCHEMA_FILES) {
    const sql = readFileSync(join(__dirname, "../sql", file), "utf8");
    db.exec(sql);
  }
  // Ensure `session.scope_id` exists after schema_hermes_parity.sql has created `session`.
  try {
    db.exec("ALTER TABLE session ADD COLUMN scope_id TEXT NOT NULL DEFAULT 'default'");
  } catch (err) {
    const msg = String((err as Error)?.message ?? err);
    if (!/duplicate column name/i.test(msg)) throw err;
  }
  migrateSchemaConstraints(db);
}

/** SQLite result codes. `errcode` carries these; `errstr` is their text. */
const SQLITE_READONLY = 8;
const SQLITE_CANTOPEN = 14;

/**
 * Whether `err` means *this location cannot hold the database*, as opposed to
 * *this database is broken* or *this repo's SQL is wrong*.
 *
 * The predicate this replaces accepted `code === "ERR_SQLITE_ERROR"`, which is
 * the code node:sqlite puts on **every** error it throws — so it also matched
 * the ones `applySchemas` raises for a corrupt file (SQLITE_NOTADB, "file is
 * not a database") or a broken `sql/*.sql`. Neither is a storage failure, and
 * treating them as one turned a corrupt audit database, or a typo in a schema
 * file, into a silent relocation of the operator's data to `/tmp` — a bug
 * laundered into a fallback. Those cases now throw.
 *
 * What still qualifies:
 *
 *  - `SQLITE_CANTOPEN` — the file could not be opened at all. node:sqlite
 *    reports a missing directory, an unwritable directory and a path that is
 *    itself a directory with this one code and the identical message ("unable
 *    to open database file"), so the error cannot tell them apart; the missing
 *    directory is instead removed as a *cause* by `mkdirSync` below, before
 *    the open is attempted.
 *  - `SQLITE_READONLY` — the file exists but cannot be written.
 *  - A genuine "disk I/O error", the original intent of this predicate.
 *  - A libuv filesystem error (`errno` + `syscall`) from creating the parent
 *    directory: EACCES, ENOTDIR, EROFS. Failing to *make* the directory is the
 *    same class of problem as failing to open inside it, and is treated the
 *    same way — fall back, loudly.
 *
 * Every one of these still lands in a different database than the caller
 * asked for, so every one of them is announced by `warnRedirect`.
 */
function isLocationUnusable(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    code?: string;
    errcode?: number;
    errno?: number;
    errstr?: string;
    syscall?: string;
    message?: string;
  };
  if (e.code === "ERR_SQLITE_ERROR") {
    return (
      e.errcode === SQLITE_CANTOPEN ||
      e.errcode === SQLITE_READONLY ||
      // Fall back to the text for a node:sqlite build that omits `errcode`.
      e.errstr === "unable to open database file" ||
      e.errstr === "disk I/O error" ||
      (typeof e.message === "string" && e.message.includes("disk I/O"))
    );
  }
  // A libuv fs error from mkdirSync — errno + syscall together identify one
  // without matching an arbitrary object that happens to carry a `code`.
  return typeof e.errno === "number" && typeof e.syscall === "string";
}

/**
 * Say, on stderr, that data is going somewhere other than where it was asked
 * to go — naming both paths.
 *
 * Chamber reports its database path in the CLI banner and in `config show`.
 * A fallback that does not announce itself makes those reports lie: the
 * operator is told `~/.local/share/chamber/chamber.sqlite` while every row
 * lands in `/tmp`, survives exactly until the next reboot, and nothing
 * anywhere says so. `docs/NEXT_LEVEL_PLAN.md` Phase 1.4 puts it plainly — an
 * audit database that silently becomes amnesiac is worse than one that fails
 * to open. The fallback stays (callers and tests depend on the `:memory:`
 * leg); the silence does not.
 *
 * stderr, not stdout, so this cannot be swallowed by a caller piping output,
 * and cannot corrupt machine-readable stdout.
 */
function warnRedirect(requested: string, actual: string, cause: unknown): void {
  const why = formatErrorChain(cause).join("; ");
  process.stderr.write(
    `chamber: WARNING — could not open the database at ${requested}: ${why}\n` +
      `chamber: WARNING — storing data at ${actual} instead. ` +
      `Data written now will NOT be in ${requested}.\n`,
  );
}

/**
 * Open Chamber's database.
 *
 * The parent directory is created here, at the point of open, rather than
 * where the path is resolved: `src/config.ts` is deliberately pure — it reads
 * settings and touches nothing — and every caller that resolves a path
 * (`src/cli.ts`, `src/server.ts`, the gateway runners, the probes) funnels
 * through this one function, so this is the only place the directory can be
 * guaranteed to exist for all of them. `~/.local/share/chamber/` does not
 * exist on a fresh machine; without this, the open below failed, the fallback
 * chain read that failure as a disk error, and Chamber silently stored
 * everything in `/tmp/chamber.sqlite` while reporting the durable path.
 *
 * On failure it still falls back to `/tmp` then `:memory:` — but never
 * silently; see `warnRedirect`.
 *
 * `onRedirect` is called with the path actually opened whenever that is not
 * the path asked for, immediately after the warning. stderr told the truth
 * already; this is how a caller that *prints* a database path can tell it too.
 * `src/cli.ts` uses it to repoint the path its banner reports, which otherwise
 * kept naming the durable location while every row went to `/tmp` — so
 * `chamber status 2>/dev/null` read as a confident success. A callback rather
 * than a changed return type on purpose: ten call sites open this database and
 * exactly one of them prints a path.
 */
/**
 * Put a file-backed database into WAL mode, and say so if it will not go.
 *
 * The default journal mode is `delete`, under which a reader and a writer
 * exclude each other outright. Measured on this repository: a second process
 * opening the database during `chamber ingest` failed the *ingest* with
 * `database is locked` and lost ~40 minutes of embedding work. The scheduled
 * job at 08:30 runs `ingest` then `verify` unattended, so the window where a
 * casual `chamber ask` or `chamber status` can kill the run is minutes long
 * and nobody is watching when it happens.
 *
 * WAL lets readers proceed against the last committed snapshot while a writer
 * appends, which is the access pattern Chamber actually has: one long writer
 * and several short readers.
 *
 * Not fatal when it fails. WAL needs shared memory and cannot be used on some
 * network filesystems, and a vault on a synced volume is exactly where that
 * turns up. Falling back to the old mode is strictly no worse than before, so
 * this warns rather than refusing to open — but it does warn, because a
 * silent fallback would leave the operator believing in a concurrency
 * guarantee they do not have.
 *
 * `:memory:` is skipped: there is no file, and journal mode is meaningless.
 */
function enableWal(db: DatabaseSync, path: string): void {
  if (path === ":memory:") return;
  // Wait for a lock instead of failing on contact.
  //
  // WAL alone is not enough, and the reason is specific to this codebase:
  // `openChamberDb` runs `applySchemas` on *every* open, which is DDL and takes
  // a write lock. So even `chamber ask`, which only reads afterwards, contends
  // at open — and WAL's concurrency guarantee covers readers against a writer,
  // never writer against writer.
  //
  // SQLite's default busy timeout is 0: the second connection gets
  // SQLITE_BUSY immediately rather than waiting the moment it could have. Five
  // seconds is far longer than schema application needs and far shorter than a
  // person will sit staring at a prompt, so a command issued during an ingest
  // now waits its turn instead of failing the ingest.
  //
  // Set before the WAL pragma because that pragma itself needs the lock.
  try {
    db.exec("PRAGMA busy_timeout = 5000");
  } catch {
    /* an unsupported pragma is not worth failing an open over */
  }
  try {
    // The pragma *returns* the mode it settled on; it does not throw when it
    // declines. Reading the result is the only way to know it took.
    const row = db.prepare("PRAGMA journal_mode = WAL").get() as
      | { journal_mode?: string }
      | undefined;
    const mode = String(row?.journal_mode ?? "").toLowerCase();
    if (mode !== "wal") {
      console.warn(
        `chamber: could not enable WAL on ${path} (mode is "${mode}"). ` +
          `Readers and writers will block each other, so a command run during ` +
          `an ingest can fail it. Common on network or synced filesystems.`,
      );
    }
  } catch (err) {
    console.warn(
      `chamber: could not enable WAL on ${path}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Permission bits that grant anything to the group or to others. */
const GROUP_AND_OTHER_BITS = 0o077;

function modeLabel(mode: number): string {
  return (mode & 0o777).toString(8).padStart(4, "0");
}

/**
 * Make sure the database file is readable by its owner alone.
 *
 * The file holds note text and OAuth tokens. SQLite creates it with the
 * process umask applied to 0644, and creates `-wal` and `-shm` with whatever
 * mode the main file has, so the only moment to get this right for a new
 * database is before SQLite opens it:
 *
 *  - Not there yet: create it empty with mode 0600 (`wx` fails if it appeared in
 *    the meantime) and let SQLite open an existing file.
 *  - There, owned by `uid`, with any group or other bit set: chmod 0600, say so
 *    once on stderr, and give an existing `-wal` and `-shm` the same treatment
 *    without further lines.
 *  - There, loose, owned by someone else: leave it alone and say so once.
 *
 * `uid` is a parameter so a test can stand in for "someone else". Windows has no
 * such bits and is skipped. A path that cannot be examined (a dangling symlink)
 * is left to SQLite, which reports it the way it always did.
 */
export function secureDatabaseFile(
  path: string,
  uid: number | undefined = process.getuid?.(),
): void {
  if (process.platform === "win32" || uid === undefined) return;
  try {
    closeSync(openSync(path, "wx", 0o600));
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch {
    return;
  }
  if (!info.isFile()) return;
  const loose = (info.mode & GROUP_AND_OTHER_BITS) !== 0;
  if (info.uid !== uid) {
    if (loose) {
      process.stderr.write(
        `chamber: ${path} is readable by other users (${modeLabel(info.mode)}) and ` +
          `owned by another user (uid ${info.uid}), so it was left as it is\n`,
      );
    }
    return;
  }
  if (loose) {
    try {
      chmodSync(path, 0o600);
      process.stderr.write(
        `chamber: tightened ${path} from ${modeLabel(info.mode)} to 0600 ` +
          `(it holds note text and tokens)\n`,
      );
    } catch (err) {
      process.stderr.write(
        `chamber: could not tighten ${path} from ${modeLabel(info.mode)}: ` +
          `${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
  for (const suffix of ["-wal", "-shm"]) {
    const side = `${path}${suffix}`;
    try {
      const sideInfo = lstatSync(side);
      if (
        sideInfo.isFile() &&
        sideInfo.uid === uid &&
        (sideInfo.mode & GROUP_AND_OTHER_BITS) !== 0
      ) {
        chmodSync(side, 0o600);
      }
    } catch {
      // No such sidecar, or one we cannot change: the main file is what holds
      // the data and the notice above already covered it.
    }
  }
}

/** Per-user fallback path in a 0700 directory, never world-shared /tmp/chamber.sqlite. */
export function tmpFallbackDbPath(uid: number | undefined = process.getuid?.()): string {
  const tag = uid !== undefined ? `chamber-${uid}` : "chamber-user";
  return join(tmpdir(), tag, "chamber.sqlite");
}

function assertOwnedDirectory(
  dir: string,
  uid: number | undefined = process.getuid?.(),
): void {
  if (process.platform === "win32" || uid === undefined) return;
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(
      `openChamberDb: refusing to use non-directory or symlink parent ${dir}`,
    );
  }
  if (st.uid !== uid) {
    throw new Error(
      `openChamberDb: refusing to use directory ${dir} owned by another user (uid ${st.uid})`,
    );
  }
  if ((st.mode & GROUP_AND_OTHER_BITS) !== 0) {
    chmodSync(dir, 0o700);
  }
}

function assertOwnedDatabaseFile(
  path: string,
  uid: number | undefined = process.getuid?.(),
): void {
  if (process.platform === "win32" || uid === undefined) return;
  let lst: Stats;
  try {
    lst = lstatSync(path);
  } catch {
    return;
  }
  if (lst.isSymbolicLink()) {
    if (lst.uid !== uid) {
      throw new Error(
        `openChamberDb: refusing to open database symlink ${path} owned by another user (uid ${lst.uid})`,
      );
    }
    try {
      const target = statSync(path);
      if (target.isFile() && target.uid !== uid) {
        throw new Error(
          `openChamberDb: refusing to open database ${path} targeting a file owned by another user (uid ${target.uid})`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("openChamberDb:")) throw err;
    }
    return;
  }
  if (lst.isFile() && lst.uid !== uid) {
    throw new Error(
      `openChamberDb: refusing to open database ${path} owned by another user (uid ${lst.uid})`,
    );
  }
}

export function openChamberDb(
  path = ":memory:",
  onRedirect?: (actual: string) => void,
): DatabaseSync {
  // A blank path is the one input that loses everything without saying so.
  //
  // `new DatabaseSync("")` does not fail. SQLite reads an empty filename as a
  // request for a *private temporary database*: it opens, `applySchemas`
  // applies, INSERTs succeed, and the entire thing is discarded when the
  // process exits. Measured, not assumed — an open, an INSERT and a SELECT
  // all succeed against `""`. And because the empty string is also the path
  // that was *asked for*, the `p !== path` test below is false, so neither
  // `warnRedirect` nor `onRedirect` fires. Total data loss, announced nowhere.
  //
  // The `/tmp` and `:memory:` legs below exist for a location that turned out
  // unusable at runtime — an environment failure the operator did not cause
  // and should not lose a command to. A blank path is not that. It is a
  // caller or configuration bug, there is no location to fall back *from*,
  // and so it throws instead. Three reasons, in order of weight:
  //
  //  - Falling back to `:memory:` with a warning would reproduce the exact
  //    failure this guard exists to stop. The process would still exit 0
  //    having stored nothing, and under the scheduled job a warning in a log
  //    nobody reads is indistinguishable from silence. A throw is the one
  //    signal a scheduler can act on.
  //  - No caller can mean it. In-memory is spelled `:memory:` and every real
  //    path is non-empty, so there is no blank-path behaviour to preserve and
  //    nothing that legitimately passes `""` to break.
  //  - The class is closed today only by convention. Every daemon and the CLI
  //    reach this function through `envSetting`'s blank-is-unset trim in
  //    src/config.ts — but ten call sites open this database, and an eleventh
  //    added tomorrow inherits none of that discipline. The rule belongs at
  //    the open, once, not at each place a path is resolved.
  //
  // Whitespace-only is refused on the same terms and for a second reason:
  // SQLite reads `"  "` as an ordinary relative filename and quietly creates
  // a file literally called `"  "` in the working directory. The value is
  // only *tested* trimmed, never used trimmed — a real path may legally carry
  // a trailing space, and silently rewriting it would be a different quiet
  // bug in place of this one.
  if (path.trim() === "") {
    throw new Error(
      `openChamberDb: refusing to open a blank database path (${JSON.stringify(path)}). ` +
        `SQLite accepts this and opens a private temporary database whose every row ` +
        `is discarded when the process exits — it does not fail, so nothing downstream ` +
        `would report the loss. Pass a filesystem path, or ":memory:" if a throwaway ` +
        `database is what you meant.`,
    );
  }

  const tmpFallback = tmpFallbackDbPath();
  const candidates =
    path === ":memory:"
      ? [":memory:"]
      : [path, tmpFallback, ":memory:"];

  let lastErr: unknown;
  for (const p of candidates) {
    try {
      if (p !== ":memory:") {
        mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
        if (p === tmpFallback) {
          assertOwnedDirectory(dirname(p));
        }
        secureDatabaseFile(p);
        assertOwnedDatabaseFile(p);
      }
      const db = new DatabaseSync(p);
      enableWal(db, p);
      applySchemas(db);
      if (p !== path) {
        warnRedirect(path, p, lastErr);
        onRedirect?.(p);
      }
      return db;
    } catch (err) {
      lastErr = err;
      if (p === ":memory:" || !isLocationUnusable(err)) throw err;
    }
  }
  throw lastErr;
}

/**
 * Open the database Chamber's *settings* name — environment, then config file,
 * then the durable default — rather than one the caller chose for itself.
 *
 * Every entry point that is not a test or a probe belongs here. Four of them
 * did not: src/server.ts, src/gateway_runner.ts, src/slack_ops.ts and
 * src/discord_ops.ts each read `process.env.CHAMBER_DB ?? "/tmp/chamber.sqlite"`
 * and none imported loadConfig. So `chamber ask` and the HTTP server held two
 * unrelated corpora, and the daemons' one — the audit chain included — was
 * gone after a reboot. Durability was a property of the CLI, not of Chamber.
 *
 * The `??` was the second half of it: it falls through on nullish only, so
 * `export CHAMBER_DB="$UNSET"` resolved to "", beat both the config file and
 * the default, and opened a private temporary SQLite database that discards
 * every row at exit. `envSetting` in src/config.ts has treated blank as unset
 * since the CLI hit this; routing through it is what extends that rule here.
 *
 * `onRedirect` is passed straight through, because a daemon that *prints* its
 * database path has the same obligation the CLI banner does — see
 * `openChamberDb` above and `listenServer` in src/server.ts.
 *
 * A function, not a module-level constant: config is read at the moment of
 * opening, so a caller that opens twice in one process sees the settings as
 * they are, and importing this module still costs no filesystem access.
 */
export function openConfiguredDb(
  onRedirect?: (actual: string) => void,
): DatabaseSync {
  return openChamberDb(loadConfig().database, onRedirect);
}
