'use strict';
const path = require('path');
require('dotenv').config();

// JWT 密钥缺失时启动即失败（fail-fast）：任何模式一致，没有任何 fallback
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  console.error('[启动失败] 缺少 JWT_SECRET 环境变量，请在 .env 里配置一个随机长字符串后再启动');
  console.error('生成方式示例：openssl rand -hex 32；配置位置与说明见 server/docs/deploy.md 第 4 步。');
  process.exit(1);
}

// 正整数环境变量读取：缺省/非法回落默认值
function intEnv(name, def) {
  const raw = process.env[name];
  if (raw == null || !String(raw).trim()) return def;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : def;
}

// trust proxy 解析（默认不信任代理头，req.ip 取套接字地址）：
//   未设/空   → false（直连形态；绝不读 X-Forwarded-For，限流不可被伪造头绕过）
//   true/1    → true（信任一切代理跳；仅当服务确实置于可控反代之后才用）
//   纯数字 n  → n（信任 n 跳代理，置于一层 Nginx 后常用 1）
//   其他字符串 → 按逗号拆成列表（支持 'loopback'/'linklocal'/'uniquelocal' 预设名与 IP/CIDR）
function parseTrustProxy(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return false;
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  if (/^\d+$/.test(s)) return Number(s);
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

module.exports = {
  port: Number(process.env.PORT || 3000),
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  // 登录/注册限流（进程内内存实现；阈值与窗口全部可用环境变量调整，见 server/docs/deploy.md 配置表）
  rateLimit: {
    loginFailWindowMs: intEnv('LOGIN_FAIL_WINDOW_MS', 10 * 60 * 1000), // 登录失败计数窗口，默认 10 分钟
    loginFailMaxPerAccount: intEnv('LOGIN_FAIL_MAX_PER_ACCOUNT', 10), // 同一学号窗口内密码错误上限（防撞库主力）
    loginFailMaxPerIp: intEnv('LOGIN_FAIL_MAX_PER_IP', 300), // 同一 IP 窗口内密码错误上限（校园网/手机流量多人共用出口 IP，故意放宽防误伤；按实际情况可在 .env 收紧）
    registerWindowMs: intEnv('REGISTER_WINDOW_MS', 60 * 60 * 1000), // 注册按 IP 计数窗口，默认 1 小时
    registerMaxPerIp: intEnv('REGISTER_MAX_PER_IP', 100), // 同一 IP 窗口内注册请求上限（放宽原因同上）
  },
  // 每日在线备份（进程内定时；详见 src/backup.js 与 server/docs/deploy.md）
  backup: {
    enabled: !['0', 'false'].includes(String(process.env.BACKUP_ENABLED == null ? '1' : process.env.BACKUP_ENABLED).trim().toLowerCase()),
    dir: process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups'), // 默认服务端目录下 backups/
    intervalMs: intEnv('BACKUP_INTERVAL_MS', 24 * 60 * 60 * 1000), // 备份间隔，默认 24 小时
    checkIntervalMs: intEnv('BACKUP_CHECK_INTERVAL_MS', 60 * 60 * 1000), // 检查间隔，默认 1 小时
    keep: intEnv('BACKUP_KEEP', 14), // 保留份数，超出删最旧
  },
};
