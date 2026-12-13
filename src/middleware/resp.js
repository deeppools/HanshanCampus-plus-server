// 统一响应包装：HTTP 恒 200，业务码区分
// 0 成功 | 1001 参数错误 | 2001 学号已存在 | 2002 账号或密码错误
// 2003 登录限流 | 2004 注册限流
// 3001 未登录或token无效 | 3002 token过期 | 4001 无权 | 5000 服务器错误
// 拼车模块：1001 兼承载状态机/业务拒绝（message 区分） | 5601 备注含违规表述
'use strict';

const MESSAGES = {
  0: '成功',
  1001: '参数错误',
  2001: '学号已存在',
  2002: '账号或密码错误',
  2003: '登录尝试次数过多',
  2004: '注册过于频繁',
  3001: '未登录或token无效',
  3002: 'token已过期',
  4001: '无权操作',
  5000: '服务器错误',
  5601: '备注含违规表述',
};

function send(res, code, data = null, message) {
  res.status(200).json({ code, message: message ?? MESSAGES[code] ?? '未知错误', data });
}

function ok(res, data = null) {
  send(res, 0, data);
}

function fail(res, code, message, data = null) {
  send(res, code, data, message);
}

// 业务异常类：路由里 throw 后由统一错误兜底接住
class ApiError extends Error {
  constructor(code, message) {
    super(message || MESSAGES[code] || '未知错误');
    this.code = code;
  }
}

module.exports = { ok, fail, send, ApiError };
