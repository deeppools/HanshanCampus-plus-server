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
// v1.0.32：回包装置 meWithPoints 抽出共用（PATCH /me 成功回包与 GET /me 同形状）
function meWithPoints(uid) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  if (!user) throw new ApiError(3001);
  const points = db
    .prepare('SELECT COALESCE(SUM(delta), 0) AS balance FROM points_ledger WHERE user_id = ?')
    .get(uid);
  return { ...publicUser(user), points_balance: points.balance };
}

router.get('/me', auth, (req, res, next) => {
  try {
    ok(res, meWithPoints(req.user.uid));
  } catch (err) {
    next(err);
  }
});

// PATCH /api/auth/me （登录态）{nickname?, avatar?} —— 资料修改（v1.0.32 账号资料）
// 两者至少给一个，否则 1001；nickname 与注册同规：去首尾空白、非空、≤20 字（提示语一致）；
// avatar 只接受两种形态：/ 开头站内路径（上传接口落库形态）或 http(s):// 地址，须为字符串、
// ≤500 字符——不收任意内容；只更新传了的字段，学号/密码/手机等其它字段一律不受理；
// 成功返回与 GET /me 相同形状（含 points_balance）。
router.patch('/me', auth, (req, res, next) => {
  try {
    const { nickname, avatar } = req.body || {};
    const hasNickname = nickname !== undefined && nickname !== null;
    const hasAvatar = avatar !== undefined && avatar !== null;
    if (!hasNickname && !hasAvatar) throw new ApiError(1001);
    let nextNickname = null;
    let nextAvatar = null;
    if (hasNickname) {
      nextNickname = String(nickname).trim();
      if (!nextNickname) throw new ApiError(1001, '昵称不能为空');
      if (nextNickname.length > 20) throw new ApiError(1001, '昵称不能超过 20 个字符');
    }
    if (hasAvatar) {
      if (typeof avatar !== 'string') throw new ApiError(1001, '头像地址不合法');
      const value = avatar.trim();
      if (!value || value.length > 500 || !(/^(https?:\/\/|\/)/.test(value))) {
        throw new ApiError(1001, '头像地址不合法');
      }
      nextAvatar = value;
    }
    const exists = db.prepare('SELECT id FROM users WHERE id = ?').get(req.user.uid);
    if (!exists) throw new ApiError(3001);
    const updates = [];
    const args = [];
    if (hasNickname) {
      updates.push('nickname = ?');
      args.push(nextNickname);
    }
    if (hasAvatar) {
      updates.push('avatar = ?');
      args.push(nextAvatar);
    }
    args.push(req.user.uid);
    db.prepare('UPDATE users SET ' + updates.join(', ') + ' WHERE id = ?').run(...args);
    ok(res, meWithPoints(req.user.uid));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
