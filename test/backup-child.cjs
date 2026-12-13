'use strict';
/**
 * 备份模块场景子进程（由 test/backup.test.js 以临时 cwd + 临时 env 拉起）。
 * cwd=临时目录 → src/config.js 的 dotenv 读 <临时目录>/.env（不存在），server/.env 全程不被读取。
 * 逐场景执行 src/backup.js 与 src/db/index.js，结果以 JSON 打到 stdout（父进程逐项断言）。
 * 场景顺序有意串行，互不共享备份目录（各自独立子目录）。
 */
const path = require('path');
const fs = require('fs');

const SERVER_DIR = path.resolve(__dirname, '..');
const BACKUP_DIR = process.env.BACKUP_DIR; // 父进程注入：<临时目录>/backups
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const db = require(path.join(SERVER_DIR, 'src', 'db', 'index.js'));
const backup = require(path.join(SERVER_DIR, 'src', 'backup.js'));

const checks = [];
function record(name, pass, detail) {
  checks.push({ name, pass: !!pass, detail: detail || '' });
}

async function main() {
  // ===== 场景 1：备份产物带时间戳文件名且 integrity_check 通过 =====
  try {
    db.exec('CREATE TABLE IF NOT EXISTS backup_probe (v TEXT)');
    db.prepare('INSERT INTO backup_probe (v) VALUES (?)').run('中文数据');
    const r = await backup.runBackupNow({ dir: BACKUP_DIR, keep: 5 });
    const nameOk = r.status === 'ok' && new RegExp('^' + backup.PREFIX + '\\d{8}-\\d{6}-[0-9a-f]{4}\\.db$').test(path.basename(r.file || ''));
    const exists = nameOk && fs.existsSync(r.file) && fs.statSync(r.file).size > 0;
    const integrity = exists && db.integrityCheck(r.file);
    // 坏文件必须判不通过（对应「校验不过就删产物」的判定依据）
    const garbage = path.join(BACKUP_DIR, 'garbage.db');
    fs.writeFileSync(garbage, 'this is not a sqlite database');
    const bad = db.integrityCheck(garbage);
    record('备份产物带时间戳文件名且 integrity_check 通过',
      nameOk && exists && integrity.ok && integrity.detail === 'ok' && bad.ok === false,
      'status=' + r.status + ' file=' + path.basename(r.file || '(无)') + ' integrity=' + (integrity ? integrity.detail : '(未执行)') + ' 坏文件判不通过=' + (bad.ok === false));
  } catch (e) {
    record('备份产物带时间戳文件名且 integrity_check 通过', false, e.message);
  }

  // ===== 场景 2：并发互斥 =====
  try {
    const p1 = backup.runBackupNow({ dir: BACKUP_DIR, keep: 5 });
    const p2 = backup.runBackupNow({ dir: BACKUP_DIR, keep: 5 }); // p1 未完成时发起 → busy
    const r1 = await p1;
    const r2 = await p2;
    const settled = !backup.isRunning();
    record('并发互斥：同一时刻仅一个备份在跑，结束后复位',
      r1.status === 'ok' && r2.status === 'busy' && settled,
      'r1=' + r1.status + ' r2=' + r2.status + ' settled=' + settled);
  } catch (e) {
    record('并发互斥：同一时刻仅一个备份在跑，结束后复位', false, e.message);
  }

  // ===== 场景 3：保留份数裁剪（keep=3，先造 4 份旧文件）=====
  try {
    const dir = path.join(BACKUP_DIR, '..', 'backups-keep');
    const old = [
      ['hanshan-backup-20260101-000000-aaaa.db', 3 * 86400000],
      ['hanshan-backup-20260102-000000-bbbb.db', 2 * 86400000],
      ['hanshan-backup-20260103-000000-cccc.db', 1 * 86400000],
      ['hanshan-backup-20260103-120000-dddd.db', 12 * 3600000],
    ];
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, age] of old) {
      const full = path.join(dir, name);
      fs.writeFileSync(full, 'not-a-real-db');
      const t = new Date(Date.now() - age);
      fs.utimesSync(full, t, t);
    }
    const r = await backup.runBackupNow({ dir, keep: 3 });
    const left = backup.listBackupFiles(dir).map((f) => f.name);
    const remainOk =
      left.length === 3 &&
      left.includes('hanshan-backup-20260103-120000-dddd.db') &&
      left.includes('hanshan-backup-20260103-000000-cccc.db') &&
      !left.includes('hanshan-backup-20260101-000000-aaaa.db') &&
      !left.includes('hanshan-backup-20260102-000000-bbbb.db') &&
      left.some((n) => n.startsWith(backup.PREFIX) && n !== old[0][0] && n !== old[1][0] && n !== old[2][0] && n !== old[3][0]);
    record('保留份数裁剪：超出 keep 删最旧', r.status === 'ok' && remainOk, 'status=' + r.status + ' 剩余=' + left.join(','));
  } catch (e) {
    record('保留份数裁剪：超出 keep 删最旧', false, e.message);
  }

  // ===== 场景 4：关闭开关 =====
  try {
    const dir = path.join(BACKUP_DIR, '..', 'backups-disabled');
    const r = await backup.runBackupNow({ dir, enabled: false, keep: 5 });
    record('关闭开关：enabled=false 不产生任何备份', r.status === 'disabled' && !fs.existsSync(dir), 'status=' + r.status);
  } catch (e) {
    record('关闭开关：enabled=false 不产生任何备份', false, e.message);
  }

  // ===== 场景 5：满间隔判定 =====
  try {
    const dir = path.join(BACKUP_DIR, '..', 'backups-fresh');
    fs.mkdirSync(dir, { recursive: true });
    const fake = path.join(dir, 'hanshan-backup-20260101-000000-eeee.db');
    fs.writeFileSync(fake, 'not-a-real-db');
    const t = new Date(Date.now() - 1000); // 「最新备份」距今 1s
    fs.utimesSync(fake, t, t);
    const fresh = await backup.maybeBackup({ dir, intervalMs: 600000, keep: 5 }); // 间隔 10 分钟 → fresh 跳过
    const stale = await backup.maybeBackup({ dir, intervalMs: 500, keep: 5 }); // 间隔 0.5s → 已满 → 备份
    record('满间隔判定：fresh 跳过 / 过期触发',
      fresh.status === 'fresh' && stale.status === 'ok',
      'fresh=' + fresh.status + ' stale=' + stale.status);
  } catch (e) {
    record('满间隔判定：fresh 跳过 / 过期触发', false, e.message);
  }

  // ===== 场景 6：备份循环（启动即备份、到点再触发、stop 后不再触发）=====
  try {
    const dir = path.join(BACKUP_DIR, '..', 'backups-loop');
    // 检查周期 150ms、间隔 500ms（检查快于间隔才叫「循环检查」；keep 调大避免裁剪干扰计数）
    const loop = backup.startBackupLoop({ dir, checkIntervalMs: 150, intervalMs: 500, keep: 50 });
    await sleep(1000); // 首检（≤150ms 内）应已备份；期间最新文件未满 500ms → 不重复备份
    const afterFirst = backup.listBackupFiles(dir).length;
    // 全部文件回拨 1s：下次 tick（150ms 周期）应判定过期并再备一次
    const past = new Date(Date.now() - 1000);
    for (const f of backup.listBackupFiles(dir)) fs.utimesSync(f.full, past, past);
    await sleep(600);
    const afterSecond = backup.listBackupFiles(dir).length;
    loop.stop();
    loop.stop(); // 幂等
    for (const f of backup.listBackupFiles(dir)) fs.utimesSync(f.full, past, past);
    await sleep(600); // 若未真正停止，这里会再产生新备份
    const afterStop = backup.listBackupFiles(dir).length;
    record('备份循环：启动即备份、到点再触发、stop 后不再触发',
      loop.enabled === true && afterFirst >= 1 && afterSecond > afterFirst && afterStop === afterSecond,
      'first=' + afterFirst + ' second=' + afterSecond + ' afterStop=' + afterStop);
  } catch (e) {
    record('备份循环：启动即备份、到点再触发、stop 后不再触发', false, e.message);
  }

  // ===== 场景 7：失败兜底 =====
  try {
    const notADir = path.join(BACKUP_DIR, '..', 'not-a-dir.txt');
    fs.writeFileSync(notADir, '占位文件：作为备份目录路径必然失败');
    const r = await backup.runBackupNow({ dir: notADir, keep: 5 });
    const settled = !backup.isRunning();
    record('失败兜底：目录不可用时返回 error 且互斥标志复位', r.status === 'error' && settled, 'status=' + r.status + ' detail=' + (r.detail || ''));
  } catch (e) {
    record('失败兜底：目录不可用时返回 error 且互斥标志复位', false, '不应抛出: ' + e.message);
  }

  // 收尾：关闭本进程数据库连接（Windows 释放文件句柄，父进程才能删临时目录）
  try { db.close(); } catch (e) { /* 忽略 */ }

  const allPass = checks.every((c) => c.pass);
  process.stdout.write(JSON.stringify({ driver: db._driver, checks }));
  process.exit(allPass ? 0 : 1);
}

main().catch((e) => {
  process.stdout.write(JSON.stringify({ driver: (db && db._driver) || '?', checks: [{ name: '子进程整体', pass: false, detail: e.message }] }));
  process.exit(1);
});
