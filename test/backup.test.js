'use strict';
/**
 * 每日备份模块测试（20261213 上线准备；Node 自带 test runner）。
 * 形态：场景在子进程里跑（test/backup-child.cjs），父进程逐项断言其结果——
 *  子进程 cwd 指到临时目录（.env 不存在），src/config.js 的 dotenv 读不到 server/.env；
 *  DB_PATH / BACKUP_DIR / JWT_SECRET 全部环境变量注入临时值，绝不触碰 server/data/hanshan.db。
 * 覆盖（子进程场景）：
 *  - 备份产物带时间戳文件名、integrity_check 通过（产物可直接只读打开校验）；
 *  - 并发互斥（同一时刻仅允许一个备份在跑）；
 *  - 保留份数裁剪（先造旧文件，超出 keep 删最旧）；
 *  - 关闭开关（BACKUP_ENABLED / opts.enabled）生效；
 *  - 「满间隔才备份」判定（fresh 跳过 / 过期触发）；
 *  - 备份循环：启动即触发首次备份、到点可再触发、stop() 后不再触发；
 *  - 失败兜底（备份目录不可用 → 记日志返回 error，不抛出、互斥标志复位）。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const SERVER_DIR = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'v1030-backup-test-'));
const DB_PATH = path.join(TMP, 'backup-test.db');
const BASE_ENV = {
  ...process.env,
  DB_PATH,
  BACKUP_DIR: path.join(TMP, 'backups'),
  JWT_SECRET: 'v1030-backup-test-secret-not-a-real-key',
};

let result = null; // 子进程回传 { driver, checks: [{name, pass, detail}] }

function runChild(rel, extraEnv) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(SERVER_DIR, rel)], {
      cwd: TMP, // 关键：远离 server/，dotenv 读不到 server/.env
      env: extraEnv ? { ...BASE_ENV, ...extraEnv } : BASE_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('exit', (code) => resolve({ code, out, err }));
    p.on('error', reject);
  });
}

before(async () => {
  // 1) 临时库建表
  const init = await runChild(path.join('src', 'db', 'init.js'));
  assert.strictEqual(init.code, 0, '临时库建表失败\n' + init.err);
  // 2) 跑备份场景子进程（子进程 stdout 混有模块日志，取最后一行 JSON）
  const child = await runChild(path.join('test', 'backup-child.cjs'));
  assert.strictEqual(child.code, 0, '备份场景子进程未全过\n' + child.out + '\n' + child.err);
  const jsonLine = child.out.trim().split(/\r?\n/).filter((l) => l.startsWith('{')).pop();
  assert.ok(jsonLine, '子进程 stdout 没有 JSON 结果行\n' + child.out);
  result = JSON.parse(jsonLine);
});

after(async () => {
  // 子进程已退出、句柄已释放；Windows 句柄迟滞兜底重试
  for (let i = 0; i < 3; i++) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch (e) { /* 重试 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
});

test('子进程场景全部通过（含驱动信息）', () => {
  assert.ok(result && result.driver, '子进程未回传结果');
  assert.ok(result.checks.every((c) => c.pass), '失败项: ' + JSON.stringify(result.checks.filter((c) => !c.pass)));
});

function check(name) {
  const found = (result && result.checks || []).filter((x) => x.name === name);
  return found;
}

const SCENARIOS = [
  '备份产物带时间戳文件名且 integrity_check 通过',
  '并发互斥：同一时刻仅一个备份在跑，结束后复位',
  '保留份数裁剪：超出 keep 删最旧',
  '关闭开关：enabled=false 不产生任何备份',
  '满间隔判定：fresh 跳过 / 过期触发',
  '备份循环：启动即备份、到点再触发、stop 后不再触发',
  '失败兜底：目录不可用时返回 error 且互斥标志复位',
];

for (const name of SCENARIOS) {
  test('场景：' + name, () => {
    const runs = check(name);
    assert.ok(runs.length >= 1, '子进程未报告该场景');
    for (const r of runs) assert.ok(r.pass, name + ' → ' + (r.detail || '（无详情）'));
  });
}
