'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db/index');
const config = require('../config');
const { ok, ApiError } = require('../middleware/resp');
const { auth } = require('../middleware/auth');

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
router.post('/register', (req, res, next) => {
  try {
    const { student_no, password, nickname } = req.body || {};
    if (!student_no || !password || !nickname) throw new ApiError(1001);
    if (!/^\d{8}$/.test(String(student_no))) throw new ApiError(1001, '学号须为8位数字');
    if (String(nickname).trim().length > 30) throw new ApiError(1001, '昵称不能超过30个字符');
    if (db.prepare('SELECT id FROM users WHERE student_no = ?').get(String(student_no))) {
      throw new ApiError(2001);
    }
    const hash = bcrypt.hashSync(String(password), SALT_ROUNDS);
    const info = db
      .prepare('INSERT INTO users (student_no, nickname, password_hash) VALUES (?, ?, ?)')
      .run(String(student_no), String(nickname), hash);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
    ok(res, { token: signToken(user), user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/login {student_no,password}
router.post('/login', (req, res, next) => {
  try {
    const { student_no, password } = req.body || {};
    if (!student_no || !password) throw new ApiError(1001);
    const user = db.prepare('SELECT * FROM users WHERE student_no = ?').get(String(student_no));
    if (!user || !bcrypt.compareSync(String(password), user.password_hash)) {
      throw new ApiError(2002);
    }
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
