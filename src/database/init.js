const db = require('./db');

function ensureColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  const exists = columns.some((item) => item.name === column);

  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id TEXT NOT NULL UNIQUE,
      first_name TEXT,
      username TEXT,
      language TEXT,
      registered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      referral_code TEXT NOT NULL UNIQUE,
      referred_by TEXT,
      points INTEGER NOT NULL DEFAULT 0,
      is_vip INTEGER NOT NULL DEFAULT 0,
      vip_expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS vip_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id TEXT NOT NULL,
      plan_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      proof_file_id TEXT,
      note TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS referrals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      referrer_id TEXT NOT NULL,
      referred_id TEXT NOT NULL UNIQUE,
      reward_points INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pair TEXT,
      direction TEXT,
      entry TEXT,
      stop_loss TEXT,
      targets TEXT,
      confidence INTEGER,
      reason TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id TEXT,
      pair TEXT,
      action TEXT,
      entry REAL,
      stop_loss REAL,
      target1 REAL,
      target2 REAL,
      status TEXT DEFAULT 'open',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS copilot_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id TEXT NOT NULL,
      pair TEXT NOT NULL DEFAULT 'XAUUSD',
      action TEXT NOT NULL,
      entry REAL NOT NULL,
      stop_loss REAL,
      target1 REAL,
      target2 REAL,
      status TEXT NOT NULL DEFAULT 'watching',
      health_status TEXT NOT NULL DEFAULT 'NEW',
      last_price REAL,
      last_score INTEGER,
      last_reason TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_copilot_user_status ON copilot_trades (telegram_id, status);

    CREATE TABLE IF NOT EXISTS news_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      news_id TEXT UNIQUE,
      alert_sent INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS alert_preferences (
      telegram_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      min_confidence INTEGER NOT NULL DEFAULT 80,
      pairs TEXT NOT NULL DEFAULT '["XAUUSD","BTCUSD","EURUSD","GBPUSD","USDJPY","EURJPY","GBPJPY","CHFJPY"]',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS alert_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id TEXT NOT NULL,
      pair TEXT NOT NULL,
      action TEXT NOT NULL,
      score INTEGER,
      confidence INTEGER,
      sent_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_alert_history_lookup ON alert_history (telegram_id, pair, action, sent_at);

    CREATE TABLE IF NOT EXISTS trend_watches (
      telegram_id TEXT NOT NULL,
      pair TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (telegram_id, pair)
    );

    CREATE INDEX IF NOT EXISTS idx_trend_watches_pair ON trend_watches (pair);

    CREATE TABLE IF NOT EXISTS academy_progress (
      telegram_id TEXT NOT NULL,
      school_key TEXT NOT NULL,
      lesson_index INTEGER NOT NULL,
      score INTEGER NOT NULL DEFAULT 100,
      completed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (telegram_id, school_key, lesson_index)
    );

    CREATE INDEX IF NOT EXISTS idx_academy_progress_user ON academy_progress (telegram_id);

    CREATE TABLE IF NOT EXISTS signal_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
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

  // Safe migration for existing databases.
  ensureColumn('users', 'language', 'TEXT');
}

if (require.main === module) {
  db.ready
    .then(() => {
      initDatabase();
      console.log('Database initialized');
    })
    .catch((error) => {
      console.error('Database initialization failed:', error);
      process.exit(1);
    });
}
module.exports = initDatabase;
