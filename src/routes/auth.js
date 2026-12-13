'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db/index');
const config = require('../config');
const { ok, ApiError } = require('../middleware/resp');
const { auth } = require('../middleware/auth');
const { loginLimiter, registerLimiter, recordLoginFailure, clearLoginFailures } = require('../middleware/rate-limit');

const router = express.Router();

const SALT_ROUNDS = 10;

function signToken(user) {
  return jwt.sign({ uid: user.id, student_no: user.student_no }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn,
  });
}

function publicUser(u) {
  return { id: u.id, student_no: u.student_no, nickname: u.nickname, avatar: u.avatar ?? null, created_at: u.created_at };
}

// POST /api/auth/register {student_no,password,nickname}
// 注册校验放宽（20261213 注册入口完善）：学号 8–12 位数字、密码 8–32 位、昵称去首尾空白后非空且 ≤20 字。
// 业务码：1001 参数错误（message 区分）/ 2001 学号已存在 / 2004 注册限流（按 IP，所有到达请求均计数）
router.post('/register', registerLimiter, (req, res, next) => {
  try {
    const { student_no, password, nickname } = req.body || {};
    if (!student_no || !password || nickname == null) throw new ApiError(1001);
    if (!/^\d{8,12}$/.test(String(student_no))) throw new ApiError(1001, '学号须为 8–12 位数字');
    if (String(password).length < 8 || String(password).length > 32) throw new ApiError(1001, '密码长度须为 8–32 位');
    const nick = String(nickname).trim();
    if (!nick) throw new ApiError(1001, '昵称不能为空');
    if (nick.length > 20) throw new ApiError(1001, '昵称不能超过 20 个字符');
    if (db.prepare('SELECT id FROM users WHERE student_no = ?').get(String(student_no))) {
      throw new ApiError(2001);
    }
    const hash = bcrypt.hashSync(String(password), SALT_ROUNDS);
    const info = db
      .prepare('INSERT INTO users (student_no, nickname, password_hash) VALUES (?, ?, ?)')
      .run(String(student_no), nick, hash);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
    ok(res, { token: signToken(user), user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/login {student_no,password}
// 限流（20261213 上线准备）：入口先查按学号 / 按 IP 的失败计数，达阈值一律拒绝（2003，先于凭证校验）；
// 只计「密码错误」事件（2002），登录成功清零该学号计数；阈值与窗口见 src/middleware/rate-limit.js
router.post('/login', loginLimiter, (req, res, next) => {
  try {
    const { student_no, password } = req.body || {};
    if (!student_no || !password) throw new ApiError(1001);
    const user = db.prepare('SELECT * FROM users WHERE student_no = ?').get(String(student_no));
    const valid = user && bcrypt.compareSync(String(password), user.password_hash);
    if (!valid) {
      recordLoginFailure(String(student_no), req.ip);
      throw new ApiError(2002);
    }
    clearLoginFailures(String(student_no));
    ok(res, { token: signToken(user), user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

// GET /api/auth/me （JWT 校验）
// S3：扩展 points_balance（积分余额=流水求和；站内激励非真钱）。仅本端点追加，
//     login/register 保持 publicUser 原形（客户端存储的用户对象结构不变）
router.get('/me', auth, (req, res, next) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.uid);
    if (!user) throw new ApiError(3001);
    const points = db
      .prepare('SELECT COALESCE(SUM(delta), 0) AS balance FROM points_ledger WHERE user_id = ?')
      .get(req.user.uid);
    ok(res, { ...publicUser(user), points_balance: points.balance });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
