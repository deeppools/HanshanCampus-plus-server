'use strict';
/**
 * GET /api/update-manifest 端点测试（v1.0.32；Node 自带 test runner，起临时实例 + 临时清单文件）。
 * 卫生红线（同 posts.mine.test.js）：
 *  - UPDATE_MANIFEST_PATH 注入临时目录文件路径；DB_PATH / JWT_SECRET / PORT 全临时值；
 *    server/data 与 server/.env 全程不被读、不被写（子进程 cwd 指到临时目录，dotenv 读不到 server/.env）；
 *  - 收尾 kill 子进程并删除整个临时目录。
 * 覆盖四类：
 *  1) 端点在册且无文件 → HTTP 200 信封、业务码 5001「暂无清单」（同时证明未被 404 兜底吞掉）；
 *  2) 放入合法清单文件 → 原样字节返回（Content-Type application/json，body 与文件逐字符相同）；
 *  3) 文件换成坏 JSON → 同一路径回 5001（证明不缓存、坏内容不放行）；
 *  4) 换回另一份合法清单 → 原样返回新内容（不注入、live read 再证一次）。
 * 用法：npm run test:update-manifest（= node --test test/update-manifest.test.js）
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const SERVER_DIR = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'updmanifest-test-'));
const DB_PATH = path.join(TMP, 'updmanifest-test.db');
const MANIFEST_PATH = path.join(TMP, 'update-manifest.json');
const PORT = 3500 + Math.floor(Math.random() * 99);
const BASE = 'http://127.0.0.1:' + PORT;
const ENV = {
  ...process.env,
  PORT: String(PORT),
  DB_PATH,
  JWT_SECRET: 'updmanifest-test-secret-not-a-real-key',
  JWT_EXPIRES_IN: '1h',
  REGISTER_MAX_PER_IP: '1000',
  BACKUP_ENABLED: '0',
  UPDATE_MANIFEST_PATH: MANIFEST_PATH,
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
  });
}

async function getEndpoint() {
  return fetch(BASE + '/api/update-manifest');
}

before(async () => {
  // 1) 临时库建表（index.js 启动期迁移需要既有表）；无 seed——本端点与数据无关
  await nodejs('src/db/init.js');
  // 2) 起临时实例，轮询就绪（探测路径就是被测端点本身；无文件时信封 5001 即就绪信号）
  serverProc = spawn(process.execPath, [path.join(SERVER_DIR, 'src', 'index.js')], {
    cwd: TMP,
    env: ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const r = await getEndpoint();
      if (r.ok) break; // HTTP 已应答 → 服务就绪
    } catch (e) { /* 未就绪继续等 */ }
    if (Date.now() > deadline) {
      throw new Error('临时实例 20s 未就绪\n' + (serverProc.stderr.read() || ''));
    }
    await new Promise((r) => setTimeout(r, 250));
  }
});

after(async () => {
  if (serverProc && serverProc.exitCode === null) serverProc.kill();
  for (let i = 0; i < 2; i++) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch (e) { /* Windows 句柄迟滞重试 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
});

test('无文件 → HTTP 200 信封业务码 5001「暂无清单」（端点在册，未被 404 兜底吞掉）', async () => {
  const res = await getEndpoint();
  assert.strictEqual(res.status, 200, 'HTTP 恒 200 信封，实得 ' + res.status);
  const body = await res.json();
  assert.strictEqual(body.code, 5001);
  assert.strictEqual(body.message, '暂无清单');
});

test('放入合法清单 → 原样字节返回（application/json，body 与文件逐字符相同，不包裹信封）', async () => {
  const manifest = {
    appid: '__UNI__97175C6',
    versionName: '1.0.32',
    versionCode: 132,
    type: 'wgt',
    wgtUrl: 'https://github.com/deeppools/HanshanCampus-plus/releases/download/v1.0.32/__UNI__97175C6-1.0.32.wgt',
    size: 12345,
    sha256: 'a'.repeat(64),
    notes: '热更源弹性',
    mandatory: false,
    minBaseVersion: null,
    communityOrigin: null,
    sources: ['https://github.com/deeppools/HanshanCampus-plus/releases/download/v1.0.32/__UNI__97175C6-1.0.32.wgt'],
  };
  const fileBody = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(MANIFEST_PATH, fileBody, 'utf8');
  const res = await getEndpoint();
  assert.strictEqual(res.status, 200);
  assert.ok((res.headers.get('content-type') || '').includes('application/json'), 'Content-Type 应为 application/json');
  const text = await res.text();
  assert.strictEqual(text, fileBody, '应原样下发文件字节（不注入不包裹）');
  assert.strictEqual(JSON.parse(text).versionCode, 132, '内容即清单对象本身');
});

test('文件换成坏 JSON → 同一路径回 5001（不缓存、坏内容不放行）', async () => {
  fs.writeFileSync(MANIFEST_PATH, '{oops-not-json', 'utf8');
  const res = await getEndpoint();
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.code, 5001);
  assert.strictEqual(body.message, '暂无清单');
});

test('换回另一份合法清单 → 原样返回新内容（每次请求重读磁盘）', async () => {
  const fileBody = JSON.stringify({ appid: '__UNI__97175C6', versionCode: 131, note: '上一版' }) + '\n';
  fs.writeFileSync(MANIFEST_PATH, fileBody, 'utf8');
  const res = await getEndpoint();
  assert.strictEqual(res.status, 200);
  const text = await res.text();
  assert.strictEqual(text, fileBody, '换文件立即生效（无缓存）');
  assert.strictEqual(JSON.parse(text).versionCode, 131, '任意合法 JSON 原样透传（端点不解释内容）');
});
