'use strict';
/**
 * 资料修改接口测试（v1.0.32 账号资料；Node 自带 test runner，起临时实例 + 临时数据库）。
 * 覆盖 PATCH /api/auth/me：未登录 3001；两项都不给 1001；昵称空/纯空白/超长 1001（与注册同提示）；
 * avatar 形态不合法（非字符串/空串/非 / 或 http(s) 开头/超 500）1001；只改昵称成功且回包形状与
 * GET /me 一致；只改头像成功（站内路径与 http 两种形态）；其它字段（学号/密码/手机）不受理；
 * 别人的资料不受影响。
 * 卫生红线（同 auth.validation.test.js）：
 *  - DB_PATH / JWT_SECRET / PORT 全部由本测试以环境变量注入临时值；绝不触碰 server/data/hanshan.db；
 *  - 子进程 cwd 指到临时目录：src/config.js 的 dotenv 读的是 <临时目录>/.env（不存在），
 *    故 server/.env 全程不被读取；
 *  - 收尾 kill 子进程并删除整个临时目录（含临时库与 WAL 伴生文件）。
 * 用法：npm run test:profile（= node --test test/auth-profile.test.js）
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const SERVER_DIR = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'v1032-profile-test-'));
const DB_PATH = path.join(TMP, 'profile-test.db');
const PORT = 3300 + Math.floor(Math.random() * 99);
const BASE = 'http://127.0.0.1:' + PORT;
const ENV = {
  ...process.env,
  PORT: String(PORT),
  DB_PATH,
  JWT_SECRET: 'v1032-profile-test-secret-not-a-real-key',
  JWT_EXPIRES_IN: '1h',
  // 注册限流按「所有到达请求」计数，本测试高频注册会触发默认阈值——放宽；限流行为由 rate-limit.test.js 覆盖
  REGISTER_MAX_PER_IP: '1000',
  // 关闭每日备份循环：备份目录默认解析到 server/backups（仓库内），临时实例一律不产生任何备份
  BACKUP_ENABLED: '0',
};

let serverProc = null;

function nodejs(rel) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(SERVER_DIR, rel)], {
      cwd: TMP, // 关键：远离 server/，dotenv 读不到 server/.env
      env: ENV,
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

async function send(method, url, body, token) {
  const res = await fetch(BASE + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.strictEqual(res.status, 200, 'HTTP 恒 200 信封，实得 ' + res.status);
  return res.json();
}

async function register(body) {
  return send('POST', '/api/auth/register', body);
}

async function patchMe(body, token) {
  return send('PATCH', '/api/auth/me', body, token);
}

async function getMe(token) {
  return send('GET', '/api/auth/me', undefined, token);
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

// 两个固定账号：A=改资料的主角，B=核对「别人的资料不受影响」
const A = { student_no: '88001001', password: 'abcd1234', nickname: '甲同学' };
const B = { student_no: '88001002', password: 'abcd1234', nickname: '乙同学' };
let tokenA = '';
let tokenB = '';

const N20 = '昵称'.repeat(11).slice(0, 20); // 恰 20 字
const N21 = '昵称'.repeat(11).slice(0, 21); // 恰 21 字

test('准备：注册 A/B 并拿到 token', async () => {
  const ra = await register(A);
  assert.strictEqual(ra.code, 0);
  tokenA = ra.data.token;
  const rb = await register(B);
  assert.strictEqual(rb.code, 0);
  tokenB = rb.data.token;
  assert.ok(tokenA && tokenB);
});

test('未登录被拒（3001）', async () => {
  const r = await patchMe({ nickname: '改昵称' }, '');
  assert.strictEqual(r.code, 3001);
});

test('两项都不给被拒（1001）：空对象 / 只带不受理字段', async () => {
  const empty = await patchMe({}, tokenA);
  assert.strictEqual(empty.code, 1001);
  const others = await patchMe({ student_no: '88009999', password: 'hack-9999' }, tokenA);
  assert.strictEqual(others.code, 1001);
});

test('昵称空串 / 纯空白被拒（1001，与注册同提示「昵称不能为空」）', async () => {
  const empty = await patchMe({ nickname: '' }, tokenA);
  assert.strictEqual(empty.code, 1001);
  assert.ok(empty.message.includes('不能为空'), empty.message);
  const blank = await patchMe({ nickname: '   ' }, tokenA);
  assert.strictEqual(blank.code, 1001);
  assert.ok(blank.message.includes('不能为空'), blank.message);
});

test('昵称超长被拒（1001，与注册同提示「昵称不能超过 20 个字符」）', async () => {
  const over = await patchMe({ nickname: N21 }, tokenA);
  assert.strictEqual(over.code, 1001);
  assert.ok(over.message.includes('20'), over.message);
});

test('avatar 非字符串被拒（1001）', async () => {
  const r = await patchMe({ avatar: 123 }, tokenA);
  assert.strictEqual(r.code, 1001);
  const r2 = await patchMe({ avatar: {} }, tokenA);
  assert.strictEqual(r2.code, 1001);
});

test('avatar 形态不合法被拒（1001）：空串 / 相对路径 / ftp / 伪协议 / 超 500 字符', async () => {
  const cases = ['', 'uploads/a.png', 'ftp://example.com/a.png', 'javascript:alert(1)', 'https:/example.com/a.png'];
  for (const avatar of cases) {
    const r = await patchMe({ avatar }, tokenA);
    assert.strictEqual(r.code, 1001, 'avatar=' + avatar + ' 应被拒');
    assert.ok(r.message.includes('头像'), r.message);
  }
  const long = await patchMe({ avatar: '/' + 'a'.repeat(500) }, tokenA);
  assert.strictEqual(long.code, 1001, '501 字符应被拒');
});

test('只改昵称成功：code 0，回包形状与 GET /me 一致（含 points_balance）', async () => {
  const r = await patchMe({ nickname: '  甲改昵称  ' }, tokenA);
  assert.strictEqual(r.code, 0);
  const d = r.data;
  for (const key of ['id', 'student_no', 'nickname', 'avatar', 'created_at', 'points_balance']) {
    assert.ok(key in d, '回包缺字段 ' + key);
  }
  assert.strictEqual(d.nickname, '甲改昵称', '入库去首尾空白');
  assert.strictEqual(d.student_no, A.student_no, '学号不变');
  const me = await getMe(tokenA);
  assert.strictEqual(me.code, 0);
  assert.strictEqual(me.data.nickname, '甲改昵称', 'GET /me 同步');
  assert.deepStrictEqual(Object.keys(me.data).sort(), Object.keys(d).sort(), '回包键集合与 GET /me 一致');
});

test('只改头像成功：站内路径与 http(s) 两种形态；两端空白去除；GET /me 同步', async () => {
  const local = await patchMe({ avatar: '  /uploads/0123456789abcdef01234567.png  ' }, tokenA);
  assert.strictEqual(local.code, 0);
  assert.strictEqual(local.data.avatar, '/uploads/0123456789abcdef01234567.png');
  const remote = await patchMe({ avatar: 'https://example.com/a.png' }, tokenA);
  assert.strictEqual(remote.code, 0);
  assert.strictEqual(remote.data.avatar, 'https://example.com/a.png');
  const me = await getMe(tokenA);
  assert.strictEqual(me.data.avatar, 'https://example.com/a.png');
});

test('昵称恰 20 字通过', async () => {
  const r = await patchMe({ nickname: N20 }, tokenA);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.data.nickname, N20);
});

test('其它字段不受理：学号 / 密码 / 手机不被改动（旧密码仍可登录）', async () => {
  const r = await patchMe({ nickname: '甲同学', password: 'newpass999', phone: '13800000000', student_no: '88007777' }, tokenA);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.data.student_no, A.student_no, '学号不被受理');
  const login = await send('POST', '/api/auth/login', { student_no: A.student_no, password: A.password });
  assert.strictEqual(login.code, 0, '旧密码仍可登录（密码未被受理）');
});

test('别人的资料不受影响：A 改资料后 B 的昵称头像照旧', async () => {
  const r = await patchMe({ nickname: '甲又改名', avatar: '/uploads/ffffffffffffffffffffffff.jpg' }, tokenA);
  assert.strictEqual(r.code, 0);
  const meB = await getMe(tokenB);
  assert.strictEqual(meB.code, 0);
  assert.strictEqual(meB.data.nickname, B.nickname, 'B 昵称不受影响');
  assert.strictEqual(meB.data.avatar, null, 'B 头像不受影响');
  assert.strictEqual(meB.data.student_no, B.student_no);
});
