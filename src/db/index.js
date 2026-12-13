// 数据库连接：优先 better-sqlite3，若无原生 prebuild 则回退 Node 22 内置 node:sqlite
// 两者统一封装出 prepare(sql) 接口，保持调用侧写法同构
'use strict';
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', '..', 'data', 'hanshan.db');
const fs = require('fs');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

let db;
// 统一事务封装：两个 driver 共用（better-sqlite3 原生 transaction；node:sqlite 手动 BEGIN/COMMIT/ROLLBACK）
function makeTransaction(execRaw) {
  return (fn) => {
    execRaw('BEGIN');
    try {
      const result = fn();
      execRaw('COMMIT');
      return result;
    } catch (err) {
      try { execRaw('ROLLBACK'); } catch (_) { /* 已回滚/连接异常时忽略 */ }
      throw err;
    }
  };
}

try {
  const BetterSqlite3 = require('better-sqlite3');
  const bdb = new BetterSqlite3(DB_PATH);
  bdb.pragma('journal_mode = WAL');
  bdb.pragma('foreign_keys = ON');
  db = {
    prepare(sql) {
      const stmt = bdb.prepare(sql);
      return {
        run: (...args) => {
          const info = stmt.run(...args);
          return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
        },
        get: (...args) => stmt.get(...args),
        all: (...args) => stmt.all(...args),
      };
    },
    exec: (sql) => bdb.exec(sql),
    transaction: makeTransaction((sql) => bdb.exec(sql)),
    // 在线备份（不直接拷文件）：better-sqlite3 内置 backup()，返回 promise（WAL 下安全快照）
    backup: (dest) => bdb.backup(dest),
    // 完整性校验：只读打开目标文件跑 PRAGMA integrity_check，返回 {ok, detail}（异常按不通过计，不外抛）
    integrityCheck: (file) => {
      let ro;
      try {
        ro = new BetterSqlite3(file, { readonly: true });
        const rows = ro.pragma('integrity_check');
        const detail = rows && rows[0] && rows[0].integrity_check ? String(rows[0].integrity_check) : 'empty';
        return { ok: detail === 'ok', detail };
      } catch (e) {
        return { ok: false, detail: e.message };
      } finally {
        try { if (ro) ro.close(); } catch (e) { /* 关闭失败忽略 */ }
      }
    },
    close: () => bdb.close(),
    _driver: 'better-sqlite3',
  };
} catch (e) {
  // 回退：node:sqlite（Node 22 experimental，--experimental-sqlite 启动）
  const { DatabaseSync } = require('node:sqlite');
  const ndb = new DatabaseSync(DB_PATH);
  ndb.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db = {
    prepare(sql) {
      const stmt = ndb.prepare(sql);
      return {
        run: (...args) => stmt.run(...args),
        get: (...args) => stmt.get(...args),
        all: (...args) => stmt.all(...args),
      };
    },
    exec: (sql) => ndb.exec(sql),
    transaction: makeTransaction((sql) => ndb.exec(sql)),
    // 在线备份（不直接拷文件）：node:sqlite 无 backup()，用 SQLite 内置的 VACUUM INTO——
    // 同为在线一致性快照（WAL 下安全），备份产物是全新独立文件，绝非文件复制
    backup: (dest) => ndb.exec(`VACUUM INTO '${String(dest).replace(/'/g, "''")}'`),
    // 完整性校验：只读打开目标文件跑 PRAGMA integrity_check，返回 {ok, detail}（异常按不通过计，不外抛）
    integrityCheck: (file) => {
      let ro;
      try {
        ro = new DatabaseSync(file, { readOnly: true });
        const rows = ro.prepare('PRAGMA integrity_check').all();
        const detail = rows && rows[0] && rows[0].integrity_check ? String(rows[0].integrity_check) : 'empty';
        return { ok: detail === 'ok', detail };
      } catch (e) {
        return { ok: false, detail: e.message };
      } finally {
        try { if (ro) ro.close(); } catch (e) { /* 关闭失败忽略 */ }
      }
    },
    close: () => ndb.close(),
    _driver: 'node:sqlite',
  };
}

module.exports = db;
