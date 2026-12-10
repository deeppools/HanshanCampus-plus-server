// JWT 认证中间件：校验 Authorization: Bearer <token>
// payload{uid, student_no}，成功后挂 req.user = { uid, student_no }
'use strict';
const jwt = require('jsonwebtoken');
const config = require('../config');
const { ApiError } = require('./resp');

function auth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) throw new ApiError(3001);
  try {
    const payload = jwt.verify(token, config.jwtSecret); // 过期抛 TokenExpiredError
    req.user = { uid: payload.uid, student_no: payload.student_no };
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') throw new ApiError(3002);
    throw new ApiError(3001);
  }
}

// 可选认证：有合法 token 则挂 req.user，否则视为匿名（不拦截）
function optionalAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) {
    try {
      const payload = jwt.verify(token, config.jwtSecret);
      req.user = { uid: payload.uid, student_no: payload.student_no };
    } catch (err) {
      /* 无效/过期 token 视为匿名 */
    }
  }
  next();
}

module.exports = { auth, optionalAuth };
