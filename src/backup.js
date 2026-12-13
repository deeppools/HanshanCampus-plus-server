// 每日在线备份（进程内定时，不依赖操作系统定时任务；由 src/index.js 启动时拉起）
// 行为：
//  - 启动后与每次检查时：最近一次成功备份距今已满间隔（或从未备份过）才执行；
//    之后每 BACKUP_CHECK_INTERVAL_MS 检查一次（默认 1 小时），满 24 小时（BACKUP_INTERVAL_MS）再做。
//  - 备份走驱动内置在线备份（better-sqlite3 backup() / node:sqlite 回退 VACUUM INTO，
//    均为在线一致性快照，绝不直接拷贝数据文件——WAL 下直接拷会撕裂）。
//  - 备份文件名带时间戳；完成后只读打开跑 PRAGMA integrity_check，不过则删除本次产物并记日志。
//  - 同一时刻只允许一个备份在跑（互斥标志）；备份失败只记日志，不影响服务。
//  - 保留份数 BACKUP_KEEP（默认 14），超出删最旧（按文件修改时间排序）。
// 测试与调用方可通过 opts 覆盖配置（enabled/dir/intervalMs/checkIntervalMs/keep）。
'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');
const db = require('./db/index');

const PREFIX = 'hanshan-backup-';
const SUFFIX = '.db';

function readOpts(opts) {
  const o = Object.assign({}, config.backup, opts || {});
  return o;
}

// 时间戳文件名：hanshan-backup-20261213-153045-4f2a.db（末尾随机段防同一秒碰撞）
function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const rand = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${rand}`;
}

function listBackupFiles(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(PREFIX) && name.endsWith(SUFFIX))
      .map((name) => {
        const full = path.join(dir, name);
        let mtime = 0;
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch (e) {
          /* 文件刚被并发删除时忽略 */
        }
        return { name, full, mtime };
      })
      .filter((f) => f.mtime > 0)
      .sort((a, b) => b.mtime - a.mtime); // 新→旧
  } catch (e) {
    return [];
  }
}

// 保留份数裁剪：超出 keep 删最旧
function prune(dir, keep) {
  const files = listBackupFiles(dir);
  for (let i = keep; i < files.length; i++) {
    try {
      fs.rmSync(files[i].full, { force: true });
      console.log(`[备份] 保留份数上限 ${keep}，已删除最旧备份 ${files[i].name}`);
    } catch (e) {
      console.error(`[备份] 删除旧备份失败 ${files[i].name}: ${e.message}`);
    }
  }
}

let running = false; // 互斥标志：同一时刻只允许一个备份在跑

// 立即执行一次备份（force 语义，不做「满间隔」判断；调用方拿到 {status, file?, detail?}）
async function runBackupNow(opts) {
  const o = readOpts(opts);
  if (!o.enabled) return { status: 'disabled' };
  if (running) return { status: 'busy' };
  running = true;
  try {
    fs.mkdirSync(o.dir, { recursive: true });
    const file = path.join(o.dir, PREFIX + stamp() + SUFFIX);
    await db.backup(file); // 在线备份（驱动内置；WAL 下安全）
    const check = db.integrityCheck(file); // 只读打开产物跑 integrity_check
    if (!check.ok) {
      fs.rmSync(file, { force: true });
      console.error(`[备份] 完整性校验未通过（integrity_check=${check.detail}），已删除本次产物`);
      return { status: 'error', detail: 'integrity_check=' + check.detail };
    }
    prune(o.dir, o.keep);
    console.log(`[备份] 在线备份完成：${file}`);
    return { status: 'ok', file };
  } catch (err) {
    // 备份失败不影响服务，只记日志
    console.error(`[备份] 备份失败（不影响服务）: ${err.message}`);
    return { status: 'error', detail: err.message };
  } finally {
    running = false;
  }
}

// 是否正在备份（测试与外部观测用）
function isRunning() {
  return running;
}

// 按「满间隔才备份」的口径判断并执行：从未备份 / 最新备份距今超过 intervalMs → 备份
async function maybeBackup(opts) {
  const o = readOpts(opts);
  if (!o.enabled) return { status: 'disabled' };
  const files = listBackupFiles(o.dir);
  const newest = files[0] || null;
  if (newest && Date.now() - newest.mtime < o.intervalMs) {
    return { status: 'fresh', file: newest.full };
  }
  const why = newest ? `最新备份距今 ${Math.round((Date.now() - newest.mtime) / 1000)}s 已满间隔` : '尚无备份';
  console.log(`[备份] 触发备份（${why}）`);
  return runBackupNow(opts);
}

// 启动备份循环：启动即先检查一次（短延迟，错开启动高峰），之后按 checkIntervalMs 周期检查
function startBackupLoop(opts) {
  const o = readOpts(opts);
  if (!o.enabled) {
    console.log('[备份] 备份功能已关闭（BACKUP_ENABLED），不启动备份循环');
    return { enabled: false, stop() {} };
  }
  const firstDelay = Math.max(50, Math.min(1000, o.checkIntervalMs));
  let stopped = false;
  let timer = null;
  const tick = () => {
    if (stopped) return;
    maybeBackup(opts).catch((err) => console.error(`[备份] 循环检查异常（不影响服务）: ${err.message}`));
  };
  timer = setInterval(tick, o.checkIntervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  const first = setTimeout(tick, firstDelay);
  if (typeof first.unref === 'function') first.unref();
  console.log(`[备份] 循环已启动：间隔 ${Math.round(o.intervalMs / 1000)}s，检查周期 ${Math.round(o.checkIntervalMs / 1000)}s，目录 ${o.dir}，保留 ${o.keep} 份`);
  return {
    enabled: true,
    stop() {
      stopped = true;
      clearInterval(timer);
      clearTimeout(first);
    },
  };
}

module.exports = { runBackupNow, maybeBackup, startBackupLoop, isRunning, listBackupFiles, PREFIX };
