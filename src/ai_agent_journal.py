"""Best-effort local recovery. Callers supply sanitized rule objects, never prompts."""
from contextlib import closing, contextmanager
import json
from pathlib import Path
import sqlite3
import time


_STATS = ("calls", "tokens", "round", "elapsedMs")
_TERMINAL = ("stopped", "completed", "blocked")
_MAX_BYTES = 64 * 1024
_ERRORS = (OSError, sqlite3.Error, ValueError, TypeError, OverflowError, RecursionError)


def _valid_id(value):
    return isinstance(value, str) and 0 < len(value) <= 2048 and bool(value.strip())


def _stats(values):
    if not isinstance(values, dict):
        raise ValueError("expected numeric run counters")
    return {k: values[k] for k in _STATS if type(values.get(k)) is int and 0 <= values[k] < 2**63}


def _encode(value):
    if not isinstance(value, dict):
        raise ValueError("expected a sanitized JSON object")
    data = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if len(data.encode("utf-8")) > _MAX_BYTES:
        raise ValueError("journal item too large")
    return data


def _decode(data):
    if not isinstance(data, str) or len(data.encode("utf-8")) > _MAX_BYTES:
        raise ValueError("invalid journal entry")
    value = json.loads(data)
    if not isinstance(value, dict):
        raise ValueError("invalid journal object")
    return value


class AgentJournal:
    RUN_TTL = 7 * 86400
    MEMORY_TTL = 30 * 86400
    CAPACITY = 256

    def __init__(self, path):
        self.path = path

    @contextmanager
    def _connect(self, write=False):
        if not self.path or (not write and not Path(self.path).is_file()):
            raise ValueError("journal unavailable")
        with closing(sqlite3.connect(self.path, timeout=0.1)) as db, db:
            if write:
                db.execute("BEGIN IMMEDIATE")
                db.execute("""CREATE TABLE IF NOT EXISTS agent_journal_runs(
                    run_id TEXT NOT NULL, session_id TEXT NOT NULL, phase TEXT NOT NULL,
                    stats TEXT NOT NULL, checkpoint TEXT, updated REAL NOT NULL,
                    PRIMARY KEY(run_id,session_id))""")
                db.execute("""CREATE TABLE IF NOT EXISTS agent_journal_memory(
                    key TEXT PRIMARY KEY, plan TEXT NOT NULL, updated REAL NOT NULL)""")
            yield db
            if write:
                for table, ttl in (("agent_journal_runs", self.RUN_TTL),
                                   ("agent_journal_memory", self.MEMORY_TTL)):
                    db.execute(f"DELETE FROM {table} WHERE updated <= ?", (time.time() - ttl,))
                    db.execute(f"""DELETE FROM {table} WHERE rowid IN
                        (SELECT rowid FROM {table} ORDER BY updated DESC, rowid DESC LIMIT -1 OFFSET ?)""",
                               (self.CAPACITY,))

    def save(self, run_id, session_id, phase, stats, checkpoint=None):
        if not all(map(_valid_id, (run_id, session_id, phase))):
            return False
        try:
            clear = phase in _TERMINAL
            candidate = None if clear or checkpoint is None else _encode(checkpoint)
            counters = _encode(_stats(stats))
            with self._connect(write=True) as db:
                db.execute("""INSERT INTO agent_journal_runs(run_id,session_id,phase,stats,checkpoint,updated)
                    VALUES (?,?,?,?,?,?) ON CONFLICT(run_id,session_id) DO UPDATE SET
                    phase=excluded.phase, stats=excluded.stats, updated=excluded.updated,
                    checkpoint=CASE WHEN ? THEN NULL ELSE coalesce(excluded.checkpoint, checkpoint) END""",
                           (run_id, session_id, phase, counters, candidate, time.time(), clear))
            return True
        except _ERRORS:
            return False

    def load(self, run_id, session_id):
        if not _valid_id(run_id) or not _valid_id(session_id):
            return None
        try:
            with self._connect() as db:
                row = db.execute("""SELECT phase,stats,checkpoint FROM agent_journal_runs
                    WHERE run_id=? AND session_id=? AND updated > ?""",
                                 (run_id, session_id, time.time() - self.RUN_TTL)).fetchone()
            if row and _valid_id(row[0]):
                return {"phase": row[0], "stats": _stats(_decode(row[1])),
                        "checkpoint": _decode(row[2]) if row[2] is not None else None}
        except _ERRORS:
            return None
        return None

    def remember(self, key, plan):
        if not _valid_id(key):
            return False
        try:
            data = _encode(plan)
            with self._connect(write=True) as db:
                db.execute("""INSERT INTO agent_journal_memory(key,plan,updated) VALUES (?,?,?)
                    ON CONFLICT(key) DO UPDATE SET plan=excluded.plan, updated=excluded.updated""",
                           (key, data, time.time()))
            return True
        except _ERRORS:
            return False

    def recall(self, key):
        if not _valid_id(key):
            return None
        try:
            with self._connect() as db:
                row = db.execute("SELECT plan FROM agent_journal_memory WHERE key=? AND updated > ?",
                                 (key, time.time() - self.MEMORY_TTL)).fetchone()
            return _decode(row[0]) if row else None
        except _ERRORS:
            return None

    def forget(self, key):
        if not _valid_id(key):
            return False
        try:
            with self._connect(write=True) as db:
                db.execute("DELETE FROM agent_journal_memory WHERE key=?", (key,))
            return True
        except _ERRORS:
            return False
