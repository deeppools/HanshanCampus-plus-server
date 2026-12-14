'use strict';
/**
 * 热更清单兜底源（v1.0.32）：GET /api/update-manifest 只读下发磁盘文件。
 * 部署：把 GitHub release 的 update-manifest.json 原文件放到 server/data/update-manifest.json 即生效。
 * 语义（与客户端 app-updater.js 多源回落对表）：
 *  - 无文件 → 业务码 5001「暂无清单」（HTTP 恒 200 信封）；
 *  - 文件存在但 JSON 解析失败 → 同 5001（坏内容不放行，客户端 validateManifest 也会再拒一道）；
 *  - 正常 → 文件原样字节返回（Content-Type: application/json），不缓存、不注入、不包裹信封
 *    ——客户端拿到字节就是清单对象本身；每次请求重读磁盘（换文件立即生效）。
 * UPDATE_MANIFEST_PATH 环境变量可覆盖文件路径（测试注入临时目录用；本地测试不碰 server/data）。
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const { fail } = require('../middleware/resp');

const MANIFEST_PATH =
  process.env.UPDATE_MANIFEST_PATH || path.join(__dirname, '..', '..', 'data', 'update-manifest.json');

const router = express.Router();

router.get('/', (_req, res) => {
  let buf;
  try {
    buf = fs.readFileSync(MANIFEST_PATH);
  } catch (e) {
    return fail(res, 5001, '暂无清单');
  }
  try {
    JSON.parse(buf.toString('utf8'));
  } catch (e) {
    return fail(res, 5001, '暂无清单');
  }
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.status(200).send(buf);
});

module.exports = router;
