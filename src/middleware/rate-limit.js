// 登录 / 注册限流中间件（进程内内存实现，零新依赖）
// 设计：固定窗口计数（Map 键 → {count, resetAt}）；窗口长度与阈值全部走 src/config.js 的
//       rateLimit 配置（环境变量可调，见 server/docs/deploy.md 配置表）；定时清理过期条目，
//       计时器 unref 不阻碍进程退出。
// 计数口径：
//  - 登录（POST /api/auth/login）：只计「密码错误」事件（业务码 2002），分学号与 IP 两个维度；
//    达到阈值后，窗口内的后续登录请求一律拒绝（先于凭证校验，业务码 2003）。缺参（1001）不计数；
//    登录成功清零该学号的失败计数。按 IP 阈值故意放宽（校园网 NAT 多人共用出口 IP）。
//  - 注册（POST /api/auth/register）：按 IP 计「所有到达的注册请求」，含参数不合法被拒的——
//    若只计成功建号，攻击者可用垃圾参数零成本打满注册接口，限流形同虚设；
//    正常用户输错参数也被计数属可接受代价（业务码 2004）。
//  - IP 取 req.ip：trust proxy 未开启时 Express 取套接字地址，绝不读 X-Forwarded-For（防伪造绕过）。
'use strict';
const config = require('../config');
const { fail } = require('./resp');

const STORE = new Map(); // key → { count, resetAt }
const CLEANUP_INTERVAL_MS = 60 * 1000;

function keyOf(prefix, id) {
  return prefix + String(id);
}

// 命中计数：窗口内累加，窗口外重置
function hit(key, windowMs) {
  const now = Date.now();
  const e = STORE.get(key);
  if (!e || now >= e.resetAt) {
    STORE.set(key, { count: 1, resetAt: now + windowMs });
    return 1;
  }
  e.count += 1;
  return e.count;
}

// 当前计数（窗口外视为 0，不立即清理，交给定时清理统一回收）
function countOf(key) {
  const now = Date.now();
  const e = STORE.get(key);
  if (!e || now >= e.resetAt) return 0;
  return e.count;
}

// 定时清理过期条目，防 Map 无限增长
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, e] of STORE) {
    if (now >= e.resetAt) STORE.delete(key);
  }
}, CLEANUP_INTERVAL_MS);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

const LOGIN_WINDOW = config.rateLimit.loginFailWindowMs;
const LOGIN_MSG_MINUTES = Math.max(1, Math.round(LOGIN_WINDOW / 60000));
const LOGIN_BLOCK_MESSAGE = `登录尝试次数过多，请 ${LOGIN_MSG_MINUTES} 分钟后再试`;

// POST /api/auth/login 入口：已达阈值（按学号或按 IP）→ 一律拒绝（先于凭证校验，不计数不延长）
function loginLimiter(req, res, next) {
  const studentNo = String((req.body || {}).student_no || '');
  if (studentNo && countOf(keyOf('login:acct:', studentNo)) >= config.rateLimit.loginFailMaxPerAccount) {
    return fail(res, 2003, LOGIN_BLOCK_MESSAGE);
  }
  if (countOf(keyOf('login:ip:', req.ip)) >= config.rateLimit.loginFailMaxPerIp) {
    return fail(res, 2003, LOGIN_BLOCK_MESSAGE);
  }
  next();
}

// 登录密码错误（2002）时调用：学号与 IP 两个维度同时 +1
function recordLoginFailure(studentNo, ip) {
  const no = String(studentNo || '');
  if (no) hit(keyOf('login:acct:', no), LOGIN_WINDOW);
  hit(keyOf('login:ip:', ip), LOGIN_WINDOW);
}

// 登录成功时调用：清零该学号的失败计数（IP 计数只统计失败，无需清）
function clearLoginFailures(studentNo) {
  STORE.delete(keyOf('login:acct:', String(studentNo || '')));
}

// POST /api/auth/register 入口：按 IP 计所有到达请求；已达阈值 → 拒绝（2004）
function registerLimiter(req, res, next) {
  const key = keyOf('register:ip:', req.ip);
  if (countOf(key) >= config.rateLimit.registerMaxPerIp) {
    return fail(res, 2004, '注册过于频繁，请稍后再试');
  }
  hit(key, config.rateLimit.registerWindowMs);
  next();
}

module.exports = { loginLimiter, registerLimiter, recordLoginFailure, clearLoginFailures };
