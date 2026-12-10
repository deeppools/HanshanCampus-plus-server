'use strict';
require('dotenv').config();

// JWT 密钥缺失时启动即失败（fail-fast），不允许弱默认 fallback
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  console.error('[启动失败] 缺少 JWT_SECRET 环境变量，请在 server/.env 中配置强随机密钥');
  process.exit(1);
}

module.exports = {
  port: Number(process.env.PORT || 3000),
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
};
