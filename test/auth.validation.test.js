'use strict';
/**
 * 注册接口校验测试（20261213 注册入口完善；Node 自带 test runner，起临时实例 + 临时数据库）。
 * 卫生红线：
 *  - DB_PATH / JWT_SECRET / PORT 全部由本测试以环境变量注入临时值；绝不触碰 server/data/hanshan.db；
 *  - 子进程 cwd 指到临时目录：src/config.js 的 dotenv 读的是 <临时目录>/.env（不存在），
 *    故 server/.env 全程不被读取；
 *  - 收尾 kill 子进程并删除整个临时目录（含临时库与 WAL 伴生文件）。
 * 用法：npm run test:auth（= node --test test/auth.validation.test.js）
 * 覆盖：学号 7/13 位拒、8/12 位过；密码 7/33 位拒；昵称空/纯空白/21 字拒、20 字过、入库去空白；
 *       重复学号 2001；登录错口令 2002（登录接口不动的回归锚）。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const SERVER_DIR = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'v1030-auth-test-'));
const DB_PATH = path.join(TMP, 'auth-test.db');
const PORT = 3200 + Math.floor(Math.random() * 99);
const BASE = 'http://127.0.0.1:' + PORT;
const ENV = {
  ...process.env,
  PORT: String(PORT),
  DB_PATH,
  JWT_SECRET: 'v1030-auth-test-secret-not-a-real-key',
  JWT_EXPIRES_IN: '1h',
  // 注册限流按「所有到达请求」计数（20261213 上线准备），本测试短时间高频注册会触发默认阈值
  // （10 次/小时/IP）——本测试目标是字段校验而非限流，故注入放宽值；限流行为由 rate-limit.test.js 覆盖
  REGISTER_MAX_PER_IP: '1000',
  // 关闭每日备份循环：备份目录默认解析到 server/backups（仓库内），临时实例一律不产生任何备份
  BACKUP_ENABLED: '0',
};

let serverProc = null;

function nodejs(rel, extra) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(SERVER_DIR, rel)], {
      cwd: TMP, // 关键：远离 server/，dotenv 读不到 server/.env
      env: extra ? { ...ENV, ...extra } : ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(rel + ' exit ' + code + '\n' + out))));
    p.on('error', reject);
    return p;
  });
}

async function post(url, body) {
  const res = await fetch(BASE + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.strictEqual(res.status, 200, 'HTTP 恒 200 信封，实得 ' + res.status);
  return res.json();
}

async function register(body) {
  return post('/api/auth/register', body);
}

before(async () => {
  // 1) 临时库建表（schema.sql → 临时 DB_PATH）
  await nodejs('src/db/init.js');
  // 2) 起临时实例，轮询就绪（只发会被拒绝的探测请求，不造数据）
  serverProc = spawn(process.execPath, [path.join(SERVER_DIR, 'src', 'index.js')], {
    cwd: TMP,
    env: ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const r = await register({ student_no: '1', password: 'x', nickname: 'ready-probe' });
      if (r && r.code === 1001) break; // 信封已回 → 服务就绪
    } catch (e) { /* 未就绪继续等 */ }
    if (Date.now() > deadline) {
      throw new Error('临时实例 20s 未就绪\n' + (serverProc.stderr.read() || ''));
    }
    await new Promise((r) => setTimeout(r, 250));
  }
});

after(async () => {
  if (serverProc && serverProc.exitCode === null) serverProc.kill();
  // 删临时目录（临时库 + WAL 伴生文件一并清除；失败兜底重试一次）
  for (let i = 0; i < 2; i++) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch (e) { /* Windows 句柄迟滞重试 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
});

const N20 = '昵称'.repeat(11).slice(0, 20); // 程序化构造，恰 20 字
const N21 = '昵称'.repeat(11).slice(0, 21); // 恰 21 字 = N20 + 1

test('学号 7 位被拒（1001，提示 8–12 位）', async () => {
  const r = await register({ student_no: '1234567', password: 'abcd1234', nickname: '甲' });
  assert.strictEqual(r.code, 1001);
  assert.ok(r.message.includes('8–12'), r.message);
});

test('学号 13 位被拒（1001，提示 8–12 位）', async () => {
  const r = await register({ student_no: '1234567890123', password: 'abcd1234', nickname: '甲' });
  assert.strictEqual(r.code, 1001);
  assert.ok(r.message.includes('8–12'), r.message);
});

test('学号非数字被拒（1001）', async () => {
  const r = await register({ student_no: '1234567a', password: 'abcd1234', nickname: '甲' });
  assert.strictEqual(r.code, 1001);
});

test('学号 8 位通过（code 0，返回 token+user）', async () => {
  const r = await register({ student_no: '88000001', password: 'abcd1234', nickname: N20 });
  assert.strictEqual(r.code, 0);
  assert.ok(r.data && r.data.token && r.data.user && r.data.user.student_no === '88000001');
});

test('学号 12 位通过（code 0）', async () => {
  const r = await register({ student_no: '123456789012', password: 'abcd1234', nickname: '乙' });
  assert.strictEqual(r.code, 0);
});

test('密码 7 位被拒（1001，提示 8–32 位）', async () => {
  const r = await register({ student_no: '88000002', password: 'abc1234', nickname: '丙' });
  assert.strictEqual(r.code, 1001);
  assert.ok(r.message.includes('8–32'), r.message);
});

test('密码 33 位被拒（1001，提示 8–32 位）', async () => {
  const r = await register({ student_no: '88000002', password: 'a'.repeat(33), nickname: '丙' });
  assert.strictEqual(r.code, 1001);
  assert.ok(r.message.includes('8–32'), r.message);
});

test('昵称空 / 纯空白被拒（1001，提示不能为空）', async () => {
  const empty = await register({ student_no: '88000003', password: 'abcd1234', nickname: '' });
  assert.strictEqual(empty.code, 1001);
  assert.ok(empty.message.includes('不能为空'), empty.message);
  const blank = await register({ student_no: '88000003', password: 'abcd1234', nickname: '    ' });
  assert.strictEqual(blank.code, 1001);
  assert.ok(blank.message.includes('不能为空'), blank.message);
});

test('昵称 21 字被拒（1001，提示不超过 20 个字符）；恰 20 字通过', async () => {
  const over = await register({ student_no: '88000003', password: 'abcd1234', nickname: N21 });
  assert.strictEqual(over.code, 1001);
  assert.ok(over.message.includes('20'), over.message);
  const ok20 = await register({ student_no: '88000003', password: 'abcd1234', nickname: N20 });
  assert.strictEqual(ok20.code, 0);
});

test('昵称入库去首尾空白', async () => {
  const r = await register({ student_no: '88000004', password: 'abcd1234', nickname: '  丁昵称  ' });
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.data.user.nickname, '丁昵称');
});

test('缺参被拒（1001）', async () => {
  const r = await register({ student_no: '88000005', password: 'abcd1234' });
  assert.strictEqual(r.code, 1001);
});

test('重复学号回业务码 2001', async () => {
  const r = await register({ student_no: '88000001', password: 'zzzz9999', nickname: '戊' });
  assert.strictEqual(r.code, 2001);
});

test('登录接口不动：错口令回 2002，正确口令过（回归锚）', async () => {
  const bad = await post('/api/auth/login', { student_no: '88000001', password: 'wrong-pass' });
  assert.strictEqual(bad.code, 2002);
  const good = await post('/api/auth/login', { student_no: '88000001', password: 'abcd1234' });
  assert.strictEqual(good.code, 0);
});
