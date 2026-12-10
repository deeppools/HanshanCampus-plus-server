// 统一图片上传端点（交付波 S2，申报书缺口 C2：B12 交易商品图 / B7 跑腿凭证）
// POST /api/uploads：登录态；multipart 单图（字段名 file）；扩展名白名单 jpg/png/webp；
//                    内容魔数复核（jpg/png/webp）；单图 ≤5MB；随机文件名；落 uploads/（服务端本地磁盘）
// 存储纪律：uploads/ 在服务端本地（WSL 侧 ~/hanshan-server/uploads/），不在仓库、不进公开仓；
//           文件名随机化（24 hex）杜绝可猜测路径；白名单+魔数双闸杜绝可执行扩展名落盘；
//           静态透出在 index.js 挂 /uploads 只读静态路由（鉴权外），本文件只管写入端点。
// 零新依赖：无 multer/busboy，手写最小 multipart 解析（单图场景足够；超限流式断开防内存放大）。
'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { ok, ApiError } = require('../middleware/resp');
const { auth } = require('../middleware/auth');

const router = express.Router();

// 上传目录：服务端仓库根的 uploads/（server/uploads → WSL 侧即 ~/hanshan-server/uploads/）
const UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true }); // 幂等建目录（首次启动/重启零副作用）

const MAX_SIZE = 5 * 1024 * 1024; // 单图 ≤5MB
// 扩展名白名单：jpg/jpeg 归一为 .jpg；禁止一切可执行/未知扩展名
const EXT_WHITELIST = { jpg: '.jpg', jpeg: '.jpg', png: '.png', webp: '.webp' };
// 本端点落盘文件名的唯一形态（trade/errand 落库校验与此处生成规则保持同源）
const UPLOAD_URL_RE = /^\/uploads\/[0-9a-f]{24}\.(jpg|png|webp)$/;
// 魔数复核：扩展名之外再验内容指纹，防「改扩展名伪装」——对不上即 1001
function sniffImageExt(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return '.png';
  if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return '.webp';
  return null;
}

// 从 Content-Type 提取 multipart boundary（无引号/带引号两种形态）
function pickBoundary(contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;,\s]+))/i.exec(contentType || '');
  return m ? (m[1] || m[2]) : null;
}

// Buffer 版 split（multipart 按 boundary 切分）
function splitBuffer(buf, sep) {
  const parts = [];
  let start = 0;
  for (;;) {
    const idx = buf.indexOf(sep, start);
    if (idx === -1) break;
    parts.push(buf.slice(start, idx));
    start = idx + sep.length;
  }
  parts.push(buf.slice(start));
  return parts;
}

// 原始请求体读取：
// - ≤ 5MB+1MB（multipart 开销余量）正常收全；
// - 超过内存上限不再保留内容（防内存放大），但继续排空连接直到 end，
//   再以 1001 信封回绝（断流会让客户端只见网络错误、拿不到可提示的业务码）；
// - 超过 64MB 滥用红线直接断流。
const HARD_CAP = 64 * 1024 * 1024;
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let oversized = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > HARD_CAP) {
        reject(new ApiError(1001, '图片不能超过5MB'));
        req.destroy();
        return;
      }
      if (size > MAX_SIZE + 1024 * 1024) {
        oversized = true;
        return; // 超限部分不保留，只排空
      }
      chunks.push(c);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (oversized) return reject(new ApiError(1001, '图片不能超过5MB'));
      resolve(Buffer.concat(chunks));
    });
  });
}

// ========== 1. POST /api/uploads 上传单图（auth；multipart 字段名 file） ==========
router.post('/', auth, async (req, res, next) => {
  try {
    const contentType = req.headers['content-type'] || '';
    if (!/^multipart\/form-data/i.test(contentType)) {
      throw new ApiError(1001, '须为 multipart/form-data 单图上传');
    }
    const boundary = pickBoundary(contentType);
    if (!boundary) throw new ApiError(1001, 'multipart boundary 缺失');

    const raw = await readRawBody(req);
    const parts = splitBuffer(raw, Buffer.from('--' + boundary));
    let fileBuf = null;
    let fileExtRaw = '';
    for (const part of parts) {
      const headEnd = part.indexOf('\r\n\r\n');
      if (headEnd === -1) continue;
      const head = part.slice(0, headEnd).toString('utf8');
      if (!/content-disposition:\s*form-data/i.test(head)) continue;
      const fileM = /filename="([^"]*)"/i.exec(head);
      if (!fileM) continue; // 普通表单字段（无 filename）忽略——单图契约只认 file
      const name = fileM[1];
      // Windows 路径形态（客户端带全路径）：只取 basename 再取扩展名
      const base = name.split(/[\\/]/).pop() || '';
      fileExtRaw = (base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : '').toLowerCase();
      fileBuf = part.slice(headEnd + 4);
      if (fileBuf.slice(-2).toString('latin1') === '\r\n') fileBuf = fileBuf.slice(0, -2);
      break; // 单图：只认第一个文件 part
    }

    if (!fileBuf || fileBuf.length === 0) throw new ApiError(1001, '缺少图片文件（字段名 file）');
    if (!fileExtRaw || !EXT_WHITELIST[fileExtRaw]) {
      throw new ApiError(1001, '图片格式仅支持 jpg/png/webp');
    }
    if (fileBuf.length > MAX_SIZE) throw new ApiError(1001, '图片不能超过5MB');
    const sniffed = sniffImageExt(fileBuf);
    if (!sniffed) throw new ApiError(1001, '图片内容不是有效的 jpg/png/webp');

    // 随机文件名：内容为准（嗅探扩展名），24 hex 随机段杜绝猜测与碰撞风险
    const filename = crypto.randomBytes(12).toString('hex') + sniffed;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), fileBuf);
    ok(res, { url: '/uploads/' + filename });
  } catch (err) {
    next(err);
  }
});

module.exports = { router, UPLOAD_DIR, UPLOAD_URL_RE };
