'use strict';
const express = require('express');
const cors = require('cors');
const path = require('path');
require('dotenv').config();
const config = require('./config');
const { fail } = require('./middleware/resp');
const { UPLOAD_DIR } = require('./routes/uploads');

const app = express();
// trust proxy：默认不信任代理头（req.ip 取套接字地址，限流不可被伪造 X-Forwarded-For 绕过）；
// 服务置于 Nginx 等反代之后时按部署手册设置 TRUST_PROXY（server/docs/deploy.md）
app.set('trust proxy', config.trustProxy);
app.use(cors());
app.use(express.json());

// 启动期幂等迁移（只加列不重建；新库由 schema.sql 直接带列，既有库在此补齐）
require('./db/migrate').runMigrations();

// S2 上传静态透出：/uploads 只读静态路由（鉴权外、无索引、拒绝 dotfile；写入只能走 POST /api/uploads）
app.use('/uploads', express.static(UPLOAD_DIR, { index: false, dotfiles: 'ignore' }));

// 路由挂载
app.use('/api/auth', require('./routes/auth'));
app.use('/api/zones', require('./routes/zones'));
app.use('/api/posts', require('./routes/posts'));
app.use('/api/posts/:id/comments', require('./routes/comments'));
app.use('/api/posts/:id/like', require('./routes/likes'));
app.use('/api/topics', require('./routes/topics'));
app.use('/api/carpool', require('./routes/carpool'));
app.use('/api/errand', require('./routes/errand'));
app.use('/api/trade', require('./routes/trade'));
app.use('/api/uploads', require('./routes/uploads').router);
// S3 双向评价+信誉：POST /api/reviews、GET /api/reviews/mine、GET /api/users/:id/reviews（同一 router 挂 /api）
app.use('/api', require('./routes/reviews'));
// S4 轻量个性推荐：GET /api/recommend（登录态；规则加权=点赞分区+3/发帖分区+2/交易品类+2，无状态计算）
app.use('/api/recommend', require('./routes/recommend'));
// v1.0.32 热更清单兜底源：GET /api/update-manifest 只读下发磁盘文件（无文件/坏 JSON → 5001）
app.use('/api/update-manifest', require('./routes/update-manifest'));

// 404 兜底（业务码 1001）
app.use((_req, res) => fail(res, 1001, '接口不存在'));

// 统一错误兜底：ApiError 按业务码，其余按 5000
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.parse.failed') return fail(res, 1001, 'JSON 解析失败');
  if (err && err.code) return fail(res, err.code, err.message);
  console.error('[5000]', err);
  return fail(res, 5000);
});

// 每日在线备份（进程内定时；同一时刻一个备份，失败只记日志不影响服务；可用 BACKUP_ENABLED 关闭）
require('./backup').startBackupLoop();

app.listen(config.port, () => {
  console.log(`[HanshanCampus+] server listening on http://localhost:${config.port}`);
});
