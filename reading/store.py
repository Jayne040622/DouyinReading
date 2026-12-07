import fcntl
import sqlite3
from contextlib import closing, contextmanager
from datetime import UTC, datetime

from .config import Settings

SCHEMA = """
CREATE TABLE IF NOT EXISTS favorites (
    position INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    generation INTEGER NOT NULL,
    title TEXT,
    description TEXT,
    author TEXT,
    has_detail INTEGER NOT NULL DEFAULT 0,
    stage TEXT NOT NULL DEFAULT 'queued',
    duration REAL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_attempt TEXT,
    error_stage TEXT,
    error TEXT,
    article TEXT,
    read_at TEXT,
    platform TEXT NOT NULL DEFAULT 'local'
);
CREATE TABLE IF NOT EXISTS removed_articles (
    id TEXT PRIMARY KEY,
    removed_at TEXT NOT NULL
);
CREATE VIEW IF NOT EXISTS active_favorites AS
    SELECT f.* FROM favorites f
    WHERE NOT EXISTS (SELECT 1 FROM removed_articles r WHERE r.id = f.id);
CREATE TABLE IF NOT EXISTS backfill_items (
    id TEXT PRIMARY KEY REFERENCES favorites(id),
    kind TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL,
    draft TEXT,
    material_hash TEXT,
    error TEXT
);
CREATE VIEW IF NOT EXISTS reading_favorites AS
    SELECT f.*, b.kind, b.draft, b.material_hash
    FROM active_favorites f LEFT JOIN backfill_items b ON b.id = f.id
    WHERE b.id IS NULL OR f.article IS NOT NULL OR (b.decision = 'candidate' AND f.stage = 'material_ready');
CREATE TABLE IF NOT EXISTS article_classifications (
    id TEXT PRIMARY KEY REFERENCES favorites(id),
    category TEXT,
    tags TEXT NOT NULL
);
CREATE VIEW IF NOT EXISTS reading_favorites_with_classification AS
    SELECT f.*, c.category, coalesce(c.tags, '[]') AS tags
    FROM reading_favorites f LEFT JOIN article_classifications c ON c.id = f.id;
CREATE TABLE IF NOT EXISTS sessions (
    digest TEXT PRIMARY KEY,
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS batches (
    day TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS batch_articles (
    day TEXT NOT NULL REFERENCES batches(day),
    article_id TEXT NOT NULL UNIQUE REFERENCES favorites(id),
    position INTEGER NOT NULL,
    PRIMARY KEY (day, position)
);
CREATE TABLE IF NOT EXISTS deliveries (
    day TEXT NOT NULL REFERENCES batches(day),
    endpoint_digest TEXT NOT NULL,
    state TEXT NOT NULL,
    error TEXT,
    PRIMARY KEY (day, endpoint_digest)
);
"""


def now() -> str:
    return datetime.now(UTC).isoformat(timespec="microseconds")


@contextmanager
def connect(settings: Settings, *, read_only: bool = False):
    path = settings.data_dir / "reading.sqlite3"
    target = path.resolve().as_uri() + "?mode=ro" if read_only else path
    with closing(sqlite3.connect(target, timeout=10, uri=read_only)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        with db:
            yield db


def initialize(settings: Settings):
    settings.data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    with connect(settings) as db:
        db.execute("PRAGMA journal_mode = WAL")
        db.executescript(SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        if not any(column["name"] == "platform" for column in db.execute("PRAGMA table_info(favorites)")):
            db.execute("ALTER TABLE favorites ADD COLUMN platform TEXT NOT NULL DEFAULT 'local'")


@contextmanager
def exclusive_job(settings: Settings):
    with (settings.data_dir / "worker.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("worker_already_running") from None
        yield
