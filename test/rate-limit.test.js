'use strict';
/**
 * 登录 / 注册限流测试（20261213 上线准备；Node 自带 test runner，临时实例 + 临时数据库）。
 * 卫生红线（同 auth.validation.test.js）：
 *  - DB_PATH / JWT_SECRET / PORT 全部由本测试以环境变量注入临时值；绝不触碰 server/data/hanshan.db；
 *  - 子进程 cwd 指到临时目录：src/config.js 的 dotenv 读的是 <临时目录>/.env（不存在），
 *    故 server/.env 全程不被读取；
 *  - 限流窗口与阈值注入很短的值（登录窗口 1.5s、注册窗口 2.5s），绝不真等 10 分钟；
 *  - 随机端口（3300 段，避开 3100 与 auth 测试的 3200 段）；收尾 kill 子进程并删除临时目录。
 * 覆盖：
 *  - 按学号失败计数达阈值后拒绝（2003 + 提示语），带正确口令也拒绝（先于凭证校验）；
 *  - 登录成功清零该学号计数；按学号维度隔离（甲被限不影响乙）；
 *  - 按 IP 失败计数跨学号累计达阈值后拒绝；窗口过期后自动恢复；
 *  - 注册按 IP 限流（2004 + 提示语；参数不合法的请求也被拒在入口，证明按「所有到达请求」计数）；
 *  - 登录限流与注册限流互不影响（双向）；
 *  - 就绪探测用缺参登录（1001，按设计不占任何限流计数）。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const SERVER_DIR = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'v1030-ratelimit-test-'));
const DB_PATH = path.join(TMP, 'rate-limit-test.db');
const PORT = 3300 + Math.floor(Math.random() * 99);
const BASE = 'http://127.0.0.1:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENV = {
  ...process.env,
  PORT: String(PORT),
  DB_PATH,
  JWT_SECRET: 'v1030-rate-limit-test-secret-not-a-real-key',
  JWT_EXPIRES_IN: '1h',
  // 短窗口短阈值注入：学号上限 3 / IP 上限 6（登录窗口 1.5s）；注册按 IP 上限 5（窗口 2.5s）
  LOGIN_FAIL_WINDOW_MS: '1500',
  LOGIN_FAIL_MAX_PER_ACCOUNT: '3',
  LOGIN_FAIL_MAX_PER_IP: '6',
  REGISTER_WINDOW_MS: '2500',
  REGISTER_MAX_PER_IP: '5',
  // 关闭每日备份循环：备份目录默认解析到 server/backups（仓库内），临时实例一律不产生任何备份
  BACKUP_ENABLED: '0',
};

let serverProc = null;

async function post(url, body) {
  const res = await fetch(BASE + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.strictEqual(res.status, 200, 'HTTP 恒 200 信封，实得 ' + res.status);
  return res.json();
}

const login = (student_no, password) => post('/api/auth/login', { student_no, password });
const register = (body) => post('/api/auth/register', body);

before(async () => {
  // 1) 临时库建表（schema.sql → 临时 DB_PATH；子进程 cwd=临时目录，读不到 server/.env）
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(SERVER_DIR, 'src', 'db', 'init.js')], {
      cwd: TMP,
      env: ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error('init exit ' + code + '\n' + out))));
    p.on('error', reject);
  });
  // 2) 起临时实例；就绪探测用缺参登录（1001，不占限流计数）
  serverProc = spawn(process.execPath, [path.join(SERVER_DIR, 'src', 'index.js')], {
    cwd: TMP,
    env: ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const r = await login('', '');
      if (r && r.code === 1001) break; // 信封已回 → 服务就绪
    } catch (e) { /* 未就绪继续等 */ }
    if (Date.now() > deadline) throw new Error('临时实例 20s 未就绪');
    await sleep(250);
  }
});

after(async () => {
  if (serverProc && serverProc.exitCode === null) serverProc.kill();
  for (let i = 0; i < 2; i++) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch (e) { /* Windows 句柄迟滞重试 */ }
    await sleep(300);
  }
});

// ===== 阶段 A：按学号的失败计数（阈值 3）与成功清零 =====

test('A1 基线：注册甲成功（code 0）', async () => {
  const r = await register({ student_no: '88000101', password: 'abcd1234', nickname: '甲' });
  assert.strictEqual(r.code, 0);
});

test('A2 错口令 2002；正确口令过且清零学号计数', async () => {
  const bad = await login('88000101', 'wrong-1');
  assert.strictEqual(bad.code, 2002);
  assert.strictEqual(bad.message, '账号或密码错误'); // 原文案不动（回归锚）
  const good = await login('88000101', 'abcd1234');
  assert.strictEqual(good.code, 0); // 成功即清零（此刻计数 1 → 0）
});

test('A3 学号失败达阈值（3 次）后拒绝：带正确口令也 2003（先于凭证校验）', async () => {
  const w1 = await login('88000101', 'wrong-1');
  const w2 = await login('88000101', 'wrong-2');
  const w3 = await login('88000101', 'wrong-3');
  assert.deepStrictEqual([w1.code, w2.code, w3.code], [2002, 2002, 2002]);
  const blocked = await login('88000101', 'abcd1234'); // 口令正确也应被拒
  assert.strictEqual(blocked.code, 2003);
  assert.strictEqual(blocked.message, '登录尝试次数过多，请 1 分钟后再试'); // 窗口注入 1.5s → 提示按 1 分钟
});

test('A4 按学号维度隔离：乙（未注册学号）不受甲影响，照常回 2002', async () => {
  const r = await login('88000102', 'wrong-1');
  assert.strictEqual(r.code, 2002); // IP 计数 5 < 6，未触发 IP 维度
});

test('A5 被限流期间的请求不延长不加重：甲再试仍 2003', async () => {
  const r = await login('88000101', 'wrong-x');
  assert.strictEqual(r.code, 2003);
});

// ===== 阶段 B：注册按 IP 限流（阈值 5 / 窗口 2.5s，先睡过阶段 A 的窗口）=====

test('B1 睡过窗口后：连续 5 次注册成功，第 6 次起 2004', async () => {
  await sleep(2600); // 登录窗口 1.5s、注册窗口 2.5s 全部过期
  const nos = ['88000201', '88000202', '88000203', '88000204', '88000205'];
  const codes = [];
  for (const no of nos) {
    const r = await register({ student_no: no, password: 'abcd1234', nickname: '批次' + no.slice(-2) });
    codes.push(r.code);
  }
  assert.deepStrictEqual(codes, [0, 0, 0, 0, 0]);
  const over = await register({ student_no: '88000206', password: 'abcd1234', nickname: '超出' });
  assert.strictEqual(over.code, 2004);
  assert.strictEqual(over.message, '注册过于频繁，请稍后再试');
});

test('B2 参数不合法的注册请求也被拒在入口（按「所有到达请求」计数）', async () => {
  const bad = await register({ student_no: 'x', password: 'short', nickname: '' });
  assert.strictEqual(bad.code, 2004); // 若只数成功建号，垃圾参数可零成本打满——故入口即拒
  assert.strictEqual(bad.message, '注册过于频繁，请稍后再试');
});

test('B3 注册限流不影响登录：登录错口令照常 2002（非 2004）', async () => {
  const r = await login('99999999', 'wrong-1');
  assert.strictEqual(r.code, 2002);
});

// ===== 阶段 C：登录按 IP 失败计数（阈值 6）+ 窗口过期恢复 =====

test('C1 睡过窗口后：跨学号累计 6 次失败（IP 达阈值），第 7 次任学号 2003', async () => {
  await sleep(2600); // 全部窗口重置
  const nos = ['91000001', '91000002', '91000003', '91000004', '91000005', '91000006'];
  for (const no of nos) {
    const r = await login(no, 'wrong-' + no.slice(-1));
    assert.strictEqual(r.code, 2002, no + ' 应照常 2002');
  }
  const blocked = await login('91000007', 'wrong-7'); // 该学号从无失败记录 → 只能是 IP 维度命中
  assert.strictEqual(blocked.code, 2003);
  assert.strictEqual(blocked.message, '登录尝试次数过多，请 1 分钟后再试');
});

test('C2 登录 IP 限流不影响注册：注册照常成功（code 0）', async () => {
  const r = await register({ student_no: '88000301', password: 'abcd1234', nickname: '不受登录限流影响' });
  assert.strictEqual(r.code, 0);
});

test('C3 窗口过期后恢复：睡过登录窗口（1.5s）再失败只回 2002，不再 2003', async () => {
  await sleep(1600); // 登录窗口 1.5s 过期（IP 与学号计数一并归零）
  const r = await login('91000999', 'wrong-9');
  assert.strictEqual(r.code, 2002);
});
