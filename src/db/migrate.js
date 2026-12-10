// 启动期幂等迁移：只加表、加列，不重建库（既有库缺列时 ALTER 补齐，缺表时 CREATE 补齐，
// 新库由 schema.sql 直接带全，重复启动零副作用）
'use strict';
const db = require('./index');

// 每个条目：{ table, column, ddl } —— 缺列才执行，重复启动零副作用
const MIGRATIONS = [
  {
    table: 'posts',
    column: 'view_count',
    ddl: "ALTER TABLE posts ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0",
  },
  // S2 图片上传：交易商品图（JSON 数组字符串，≤3 张，元素=/uploads/<随机文件>）与跑腿完成凭证（单张同形）
  {
    table: 'trade_listings',
    column: 'images',
    ddl: "ALTER TABLE trade_listings ADD COLUMN images TEXT",
  },
  // 论坛帖子配图：JSON 数组字符串，≤3 张，元素形态与 trade_listings.images 同规格
  {
    table: 'posts',
    column: 'images',
    ddl: "ALTER TABLE posts ADD COLUMN images TEXT",
  },
  {
    table: 'errand_orders',
    column: 'proof_image',
    ddl: "ALTER TABLE errand_orders ADD COLUMN proof_image TEXT",
  },
];

// 新增整表迁移（S3 双向评价 + 积分流水）：既有库缺表时 CREATE 补齐（IF NOT EXISTS 本身幂等），
// 全新库由 schema.sql 直接带表，此处空转。索引随表语句一并带上，均 IF NOT EXISTS
const TABLE_MIGRATIONS = [
  {
    table: 'reviews',
    ddl: `CREATE TABLE IF NOT EXISTS reviews (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      kind       TEXT NOT NULL CHECK(kind IN ('errand','trade')),
      ref_id     INTEGER NOT NULL,
      from_user  INTEGER NOT NULL REFERENCES users(id),
      to_user    INTEGER NOT NULL REFERENCES users(id),
      rating     INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
      comment    TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      UNIQUE(kind, ref_id, from_user),
      CHECK(from_user <> to_user)
    )`,
  },
  {
    table: 'points_ledger',
    ddl: `CREATE TABLE IF NOT EXISTS points_ledger (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      delta      INTEGER NOT NULL,
      reason     TEXT NOT NULL CHECK(reason IN ('errand_complete','trade_complete')),
      ref        INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      UNIQUE(user_id, reason, ref)
    )`,
  },
];

// 索引补齐：恒执行（IF NOT EXISTS 幂等）——覆盖「表由 schema.sql 建但索引缺失」与「表由本迁移补建」两条路径
const INDEX_MIGRATIONS = [
  "CREATE INDEX IF NOT EXISTS idx_reviews_to_user ON reviews(to_user, id DESC)",
  "CREATE INDEX IF NOT EXISTS idx_reviews_ref ON reviews(kind, ref_id)",
  "CREATE INDEX IF NOT EXISTS idx_points_user ON points_ledger(user_id, id DESC)",
];

function runMigrations() {
  const applied = [];
  for (const m of TABLE_MIGRATIONS) {
    const cols = db.prepare(`PRAGMA table_info(${m.table})`).all();
    if (cols.length) continue; // 表已在，幂等跳过
    db.exec(m.ddl);
    applied.push(`table:${m.table}`);
  }
  for (const ddl of INDEX_MIGRATIONS) {
    db.exec(ddl);
  }
  for (const m of MIGRATIONS) {
    const cols = db.prepare(`PRAGMA table_info(${m.table})`).all();
    if (!cols.length) continue; // 表尚不存在（全新库走 schema.sql 建表路径），跳过
    if (cols.some((c) => c.name === m.column)) continue; // 列已在，幂等跳过
    db.prepare(m.ddl).run();
    applied.push(`${m.table}.${m.column}`);
  }
  return applied;
}

module.exports = { runMigrations };
