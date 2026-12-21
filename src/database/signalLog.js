const db = require('./db');

// Signal record: every signal the bot generates is written here at the moment
// it is generated, then scored forward against what price actually did.
// Measurement only - nothing here sends anything to anyone.

function ensureTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS signal_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      pass_id TEXT,
      expires_at TEXT,
      source TEXT NOT NULL,
      strategy TEXT,
      timeframe TEXT,
      direction TEXT,
      decision TEXT,
      entry REAL,
      stop_loss REAL,
      tp1 REAL,
      tp2 REAL,
      confluence_score INTEGER,
      ai_confidence REAL,
      status TEXT NOT NULL DEFAULT 'open',
      outcome TEXT,
      close_price REAL,
      closed_at TEXT,
      realized_r REAL,
      result TEXT,
      checked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_signal_log_status ON signal_log (status);
    CREATE INDEX IF NOT EXISTS idx_signal_log_strategy ON signal_log (strategy);
    CREATE INDEX IF NOT EXISTS idx_signal_log_created ON signal_log (created_at);
  `);
  ensurePassColumn();
}

// pass_id groups the rows one evaluation cycle wrote. A pass is one decision:
// every strategy that fires in the same cycle shares the pass, because they all
// enter at the same live price. A single-row cycle is a pass of one. Rows written
// before this column existed are backfilled from created_at, which is one value
// per cycle (same created_at and same entry means the same pass).
function ensurePassColumn() {
  const columns = db.prepare('PRAGMA table_info(signal_log)').all();
  if (!columns.some((column) => column.name === 'pass_id')) {
    db.exec('ALTER TABLE signal_log ADD COLUMN pass_id TEXT');
  }
  db.exec("UPDATE signal_log SET pass_id = created_at WHERE pass_id IS NULL OR pass_id = ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_signal_log_pass ON signal_log (pass_id)');
}

function clean(value) {
  if (value === undefined) return null;
  return value;
}

function insertSignal(signal) {
  ensureTable();
  db.prepare(`
    INSERT INTO signal_log
      (created_at, pass_id, expires_at, source, strategy, timeframe, direction, decision,
       entry, stop_loss, tp1, tp2, confluence_score, ai_confidence, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')
  `).run(
    clean(signal.created_at),
    clean(signal.pass_id),
    clean(signal.expires_at),
    clean(signal.source),
    clean(signal.strategy),
    clean(signal.timeframe),
    clean(signal.direction),
    clean(signal.decision),
    clean(signal.entry),
    clean(signal.stop_loss),
    clean(signal.tp1),
    clean(signal.tp2),
    clean(signal.confluence_score),
    clean(signal.ai_confidence)
  );
  const row = db.prepare('SELECT id FROM signal_log ORDER BY id DESC LIMIT 1').get();
  return row ? Number(row.id) : null;
}

function getOpenSignals() {
  ensureTable();
  return db.prepare(`SELECT * FROM signal_log WHERE status = 'open' ORDER BY id ASC`).all();
}

function hasOpenSignal(strategy) {
  ensureTable();
  const row = db.prepare("SELECT id FROM signal_log WHERE status = 'open' AND strategy = ? LIMIT 1").get(String(strategy));
  return !!row;
}

function getSignalById(id) {
  ensureTable();
  return db.prepare('SELECT * FROM signal_log WHERE id = ?').get(Number(id)) || null;
}

function closeSignal(id, result) {
  ensureTable();
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE signal_log
    SET status = 'closed', outcome = ?, close_price = ?, closed_at = ?,
        realized_r = ?, result = ?, checked_at = ?
    WHERE id = ? AND status = 'open'
  `).run(
    clean(result.outcome),
    clean(result.close_price),
    clean(result.closed_at),
    clean(result.realized_r),
    clean(result.result),
    now,
    Number(id)
  );
}

function touchSignal(id) {
  ensureTable();
  db.prepare('UPDATE signal_log SET checked_at = ? WHERE id = ?').run(new Date().toISOString(), Number(id));
}

function getSignalStats(days) {
  ensureTable();
  const windowDays = Number(days) || 7;
  const cutoff = new Date(Date.now() - windowDays * 86400000).toISOString();
  const rows = db.prepare('SELECT * FROM signal_log WHERE created_at >= ? ORDER BY id DESC').all(cutoff);
  const byStrategy = {};
  for (const row of rows) {
    const key = row.strategy || row.source || 'unknown';
    if (!byStrategy[key]) {
      byStrategy[key] = {
        strategy: key, total: 0, open: 0, closed: 0,
        won: 0, lost: 0, flat: 0,
        tp1: 0, tp2: 0, sl: 0, expired: 0,
        rSum: 0, rCount: 0
      };
    }
    const s = byStrategy[key];
    s.total += 1;
    if (row.status !== 'closed') { s.open += 1; continue; }
    s.closed += 1;
    if (row.outcome === 'TP1') s.tp1 += 1;
    else if (row.outcome === 'TP2') s.tp2 += 1;
    else if (row.outcome === 'SL') s.sl += 1;
    else if (row.outcome === 'EXPIRED') s.expired += 1;
    if (row.result === 'win') s.won += 1;
    else if (row.result === 'loss') s.lost += 1;
    else if (row.result === 'flat') s.flat += 1;
    const r = Number(row.realized_r);
    if (row.realized_r !== null && row.realized_r !== undefined && Number.isFinite(r)) {
      s.rSum += r;
      s.rCount += 1;
    }
  }
  const strategies = Object.values(byStrategy).map(s => ({
    ...s,
    avgR: s.rCount ? Number((s.rSum / s.rCount).toFixed(3)) : null,
    winRate: (s.won + s.lost) ? Number(((s.won / (s.won + s.lost)) * 100).toFixed(1)) : null
  })).sort((a, b) => b.total - a.total);
  return {
    days: windowDays,
    total: rows.length,
    open: rows.filter(r => r.status !== 'closed').length,
    closed: rows.filter(r => r.status === 'closed').length,
    strategies
  };
}

module.exports = { ensureTable, insertSignal, getOpenSignals, getSignalById, hasOpenSignal, closeSignal, touchSignal, getSignalStats };
