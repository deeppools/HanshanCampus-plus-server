'use strict';
/**
 * 「我的帖子」接口测试（20261213 新增 GET /api/posts/mine；Node 自带 test runner，起临时实例 + 临时数据库）。
 * 卫生红线（同 auth.validation.test.js）：
 *  - DB_PATH / JWT_SECRET / PORT 全部由本测试以环境变量注入临时值；绝不触碰 server/data/hanshan.db；
 *  - 子进程 cwd 指到临时目录：src/config.js 的 dotenv 读的是 <临时目录>/.env（不存在），
 *    故 server/.env 全程不被读取；
 *  - 收尾 kill 子进程并删除整个临时目录（含临时库与 WAL 伴生文件）。
 * 造数据：全部走接口——注册甲/乙两账号、各自发帖；分区用项目自带 seed 脚本灌进临时库（server/data 只读不动）。
 * 覆盖（按功能点共六类：鉴权、归属与隔离、匿名脱敏、出口键卫生、游标分页含非法 cursor、软删同步）：
 *  1) 未登录请求 → 业务码 3001（同时证明未被 GET /:id 吞成 1001——路由注册顺序正确）；
 *  2) 甲发 3 条、乙发 1 条：甲的 mine 恰好 3 条且 id 降序、不含乙的；乙的 mine 恰好 1 条；
 *  3) 匿名帖：甲的 mine 里 is_anonymous=1、author.nickname=「匿名同学」、is_owner=true；
 *     公开列表（无令牌）同样只显示「匿名同学」；任何条目都没有 author_id 这个键；
 *  4) 分页：limit=2 → 2 条且 next_cursor=第 2 条 id 字符串；带 cursor 翻页 → 1 条且 next_cursor=null；
 *     cursor=abc → 1001；
 *  5) 甲软删 1 条后：mine 同步变少，公开列表里也没有它。
 * 用法：npm run test:posts-mine（= node --test test/posts.mine.test.js）
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const SERVER_DIR = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'myposts-test-'));
const DB_PATH = path.join(TMP, 'myposts-test.db');
const PORT = 3400 + Math.floor(Math.random() * 99);
const BASE = 'http://127.0.0.1:' + PORT;
const ENV = {
  ...process.env,
  PORT: String(PORT),
  DB_PATH,
  JWT_SECRET: 'myposts-test-secret-not-a-real-key',
  JWT_EXPIRES_IN: '1h',
  // 注册限流按「所有到达请求」计数（20261213 上线准备），本测试短时间高频注册会触发默认阈值——
  // 本测试目标是 mine 接口而非限流，故注入放宽值；限流行为由 rate-limit.test.js 覆盖
  REGISTER_MAX_PER_IP: '1000',
  // 关闭每日备份循环：临时实例一律不产生任何备份
  BACKUP_ENABLED: '0',
};

let serverProc = null;
let zoneId = null; // seed 脚本灌入的第一个分区 id（发帖用）
let jiaToken = null;
let yiToken = null;
let jiaIds = []; // 甲的 3 条帖子 id（发帖顺序，id 递增）
let yiId = null; // 乙的帖子 id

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
  });
}

async function get(url, token) {
  const res = await fetch(BASE + url, {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  });
  assert.strictEqual(res.status, 200, 'HTTP 恒 200 信封，实得 ' + res.status);
  return res.json();
}

async function post(url, body, token) {
  const res = await fetch(BASE + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  assert.strictEqual(res.status, 200, 'HTTP 恒 200 信封，实得 ' + res.status);
  return res.json();
}

async function del(url, token) {
  const res = await fetch(BASE + url, {
    method: 'DELETE',
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  });
  assert.strictEqual(res.status, 200, 'HTTP 恒 200 信封，实得 ' + res.status);
  return res.json();
}

async function createPost(token, body) {
  const r = await post('/api/posts', { zone_id: zoneId, title: '标题', content: '正文内容', ...body }, token);
  assert.strictEqual(r.code, 0, '发帖应成功：' + JSON.stringify(r));
  return r.data.id;
}

before(async () => {
  // 1) 临时库建表（schema.sql → 临时 DB_PATH），再用项目自带 seed 脚本灌 4 个分区（只进临时库）
  await nodejs('src/db/init.js');
  await nodejs('src/db/seed.js');
  // 2) 起临时实例，轮询就绪（只发只读的 GET /api/zones 探测，不造数据）
  serverProc = spawn(process.execPath, [path.join(SERVER_DIR, 'src', 'index.js')], {
    cwd: TMP,
    env: ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const r = await get('/api/zones');
      if (r && r.code === 0 && Array.isArray(r.data) && r.data.length) {
        zoneId = r.data[0].id;
        break; // 信封已回且分区就绪 → 服务就绪
      }
    } catch (e) { /* 未就绪继续等 */ }
    if (Date.now() > deadline) {
      throw new Error('临时实例 20s 未就绪\n' + (serverProc.stderr.read() || ''));
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  // 3) 接口造数据：注册甲乙两账号
  const rj = await post('/api/auth/register', { student_no: '88000101', password: 'abcd1234', nickname: '甲' });
  assert.strictEqual(rj.code, 0, '注册甲应成功');
  jiaToken = rj.data.token;
  const ry = await post('/api/auth/register', { student_no: '88000102', password: 'abcd1234', nickname: '乙' });
  assert.strictEqual(ry.code, 0, '注册乙应成功');
  yiToken = ry.data.token;
  // 甲发 3 条（第 2 条匿名），乙发 1 条（id 随发帖顺序递增）
  jiaIds.push(await createPost(jiaToken, { title: '甲第一条', content: '实名内容一', is_anonymous: false }));
  jiaIds.push(await createPost(jiaToken, { title: '甲匿名帖', content: '匿名内容', is_anonymous: true }));
  jiaIds.push(await createPost(jiaToken, { title: '甲第三条', content: '实名内容三', is_anonymous: false }));
  yiId = await createPost(yiToken, { title: '乙唯一一条', content: '乙的内容', is_anonymous: false });
});

after(async () => {
  if (serverProc && serverProc.exitCode === null) serverProc.kill();
  // 删临时目录（临时库 + WAL 伴生文件一并清除；失败兜底重试一次）
  for (let i = 0; i < 2; i++) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch (e) { /* Windows 句柄迟滞重试 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
});

test('未登录请求 mine → 业务码 3001（未被 GET /:id 吞成 1001，注册顺序正确）', async () => {
  const r = await get('/api/posts/mine');
  assert.strictEqual(r.code, 3001); // 若被 /:id 吞掉会回 1001「帖子不存在」
  assert.strictEqual(r.message, '未登录或token无效');
});

test('token 无效同样 3001', async () => {
  const r = await get('/api/posts/mine', 'not-a-valid-token');
  assert.strictEqual(r.code, 3001);
});

test('甲的 mine 恰好 3 条、id 降序、不含乙的；乙的 mine 恰好 1 条', async () => {
  const mj = await get('/api/posts/mine', jiaToken);
  assert.strictEqual(mj.code, 0);
  assert.strictEqual(mj.data.items.length, 3);
  const got = mj.data.items.map((p) => p.id);
  assert.deepStrictEqual(got, [...jiaIds].sort((a, b) => b - a), '应为 id 降序（最新在前）');
  assert.ok(!got.includes(yiId), '甲的 mine 不得含乙的帖子');
  const my = await get('/api/posts/mine', yiToken);
  assert.strictEqual(my.code, 0);
  assert.strictEqual(my.data.items.length, 1);
  assert.strictEqual(my.data.items[0].id, yiId);
});

test('mine 每条 is_owner 恒为 true', async () => {
  const mj = await get('/api/posts/mine', jiaToken);
  for (const p of mj.data.items) assert.strictEqual(p.is_owner, true);
});

test('匿名帖：mine 与公开列表同显「匿名同学」，任何条目无 author_id 键', async () => {
  const mj = await get('/api/posts/mine', jiaToken);
  const anon = mj.data.items.find((p) => p.id === jiaIds[1]);
  assert.ok(anon, 'mine 里应有那条匿名帖');
  assert.strictEqual(anon.is_anonymous, 1);
  assert.strictEqual(anon.author.nickname, '匿名同学');
  assert.strictEqual(anon.is_owner, true); // 匿名帖本人看自己的 mine 仍是 owner
  // 公开列表（无令牌）里这条同样只显示「匿名同学」
  const pub = await get('/api/posts?limit=50');
  assert.strictEqual(pub.code, 0);
  const pubAnon = pub.data.items.find((p) => p.id === jiaIds[1]);
  assert.ok(pubAnon, '公开列表里应有那条匿名帖');
  assert.strictEqual(pubAnon.is_anonymous, 1);
  assert.strictEqual(pubAnon.author.nickname, '匿名同学');
  // 出口脱敏：mine 与公开列表的任何条目都没有 author_id 这个键
  for (const p of mj.data.items) assert.ok(!('author_id' in p), 'mine 条目不得出现 author_id');
  for (const p of pub.data.items) assert.ok(!('author_id' in p), '公开列表条目不得出现 author_id');
});

test('分页：limit=2 → 2 条且 next_cursor=第 2 条 id；带 cursor 翻页 → 1 条且 next_cursor=null', async () => {
  const p1 = await get('/api/posts/mine?limit=2', jiaToken);
  assert.strictEqual(p1.code, 0);
  assert.strictEqual(p1.data.items.length, 2);
  assert.deepStrictEqual(p1.data.items.map((p) => p.id), [jiaIds[2], jiaIds[1]]);
  assert.strictEqual(p1.data.next_cursor, String(jiaIds[1]), 'next_cursor 应为第 2 条 id 的字符串');
  const p2 = await get('/api/posts/mine?limit=2&cursor=' + p1.data.next_cursor, jiaToken);
  assert.strictEqual(p2.code, 0);
  assert.strictEqual(p2.data.items.length, 1);
  assert.strictEqual(p2.data.items[0].id, jiaIds[0]);
  assert.strictEqual(p2.data.next_cursor, null, '没有更多时 next_cursor 为 null');
});

test('非法 cursor=abc → 业务码 1001', async () => {
  const r = await get('/api/posts/mine?cursor=abc', jiaToken);
  assert.strictEqual(r.code, 1001);
});

test('甲软删 1 条后：mine 变 2 条，公开列表里也没有它', async () => {
  const gone = jiaIds[0];
  const d = await del('/api/posts/' + gone, jiaToken);
  assert.strictEqual(d.code, 0);
  assert.strictEqual(d.data.deleted, true);
  const mj = await get('/api/posts/mine', jiaToken);
  assert.strictEqual(mj.code, 0);
  assert.strictEqual(mj.data.items.length, 2, '软删后 mine 应只剩 2 条');
  assert.deepStrictEqual(mj.data.items.map((p) => p.id), [jiaIds[2], jiaIds[1]]);
  const pub = await get('/api/posts?limit=50');
  assert.strictEqual(pub.code, 0);
  assert.ok(!pub.data.items.some((p) => p.id === gone), '公开列表里不得再有已软删的帖子');
});
