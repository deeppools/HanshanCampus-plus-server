'use strict';
const express = require('express');
const db = require('../db/index');
const { ok, ApiError } = require('../middleware/resp');
const { auth, optionalAuth } = require('../middleware/auth');
const { sanitizePost } = require('../utils/sanitize');

const router = express.Router();

// 帖子配图（选填，≤3 张）：元素必须是本服务 /api/uploads 产出形态（/uploads/<24hex>.<jpg|png|webp>），
// 去重后 JSON 数组字符串落库；去重后仍 >3 张即拒绝；空数组/未传视为无图。
// 拒绝任何外链/相对路径——静默忽略会掩盖前端 bug（交易商品图 parseImages 同模式）
const UPLOAD_URL_RE = /^\/uploads\/[0-9a-f]{24}\.(jpg|png|webp)$/;
function parsePostImages(v) {
  if (v === undefined || v === null || v === '') return null;
  if (!Array.isArray(v) || v.some((u) => typeof u !== 'string')) {
    throw new ApiError(1001, 'images 须为图片链接数组');
  }
  const urls = [];
  for (const u of v) {
    if (!UPLOAD_URL_RE.test(u)) throw new ApiError(1001, '帖子配图链接不合法');
    if (!urls.includes(u)) urls.push(u);
  }
  if (urls.length > 3) throw new ApiError(1001, '帖子配图最多 3 张');
  return urls.length ? JSON.stringify(urls) : null;
}

// 契约扩展：登录态下附加 is_owner（服务端比对 JWT uid 与 author_id；匿名帖本人同样为 true；author_id 仍绝不输出）
function withOwner(req, row) {
  const post = sanitizePost(row);
  post.is_owner = !!req.user && row.author_id === req.user.uid;
  return post;
}

const POST_SELECT = `
  SELECT p.*, u.nickname AS author_nickname, u.avatar AS author_avatar
  FROM posts p JOIN users u ON u.id = p.author_id
  WHERE p.is_deleted = 0`;

// GET /api/posts query{zone_id, keyword, cursor, limit=10, sort=new|hot}
// keyword：标题/正文 LIKE 匹配，可与 zone_id 组合；空串视为不过滤（=全部）
// cursor 约定：sort=new 时为「上一页最后一条帖子的 id」，sort=hot 时为「已取过的条数(偏移量)」
router.get('/', optionalAuth, (req, res, next) => {
  try {
    const { zone_id, keyword, cursor, sort = 'new' } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);

    if (zone_id !== undefined && !Number.isInteger(Number(zone_id))) throw new ApiError(1001);
    if (!['new', 'hot'].includes(sort)) throw new ApiError(1001);

    let sql = POST_SELECT;
    const params = [];
    if (zone_id !== undefined) {
      sql += ' AND p.zone_id = ?';
      params.push(Number(zone_id));
    }
    if (keyword !== undefined && String(keyword).trim() !== '') {
      sql += ' AND (p.title LIKE ? OR p.content LIKE ?)';
      const like = `%${String(keyword).trim()}%`;
      params.push(like, like);
    }

    if (sort === 'new') {
      // 游标 = 上一页末尾 id，向前翻页
      if (cursor !== undefined) {
        if (!Number.isInteger(Number(cursor))) throw new ApiError(1001);
        sql += ' AND p.id < ?';
        params.push(Number(cursor));
      }
      sql += ' ORDER BY p.id DESC LIMIT ?';
      params.push(limit + 1);
      const rows = db.prepare(sql).all(...params);
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map((r) => withOwner(req, r));
      ok(res, { items, next_cursor: hasMore ? String(items[items.length - 1].id) : null });
    } else {
      // 热度排序：score = like_count*3 + comment_count*2 + 时衰（见 /api/topics/hot 注释）
      // 游标 = 偏移量（客户端透传回 next_cursor）
      const offset = Math.max(parseInt(cursor, 10) || 0, 0);
      sql += ` ORDER BY (p.like_count * 3 + p.comment_count * 2) / (1 + MAX(julianday('now','localtime') - julianday(p.created_at), 0) / 7.0) DESC,
               p.id DESC LIMIT ? OFFSET ?`;
      params.push(limit + 1, offset);
      const rows = db.prepare(sql).all(...params);
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map((r) => withOwner(req, r));
      ok(res, { items, next_cursor: hasMore ? String(offset + limit) : null });
    }
  } catch (err) {
    next(err);
  }
});

// GET /api/posts/mine query{cursor, limit=10} 我的帖子（必须登录）
// 返回当前登录用户自己发的未删帖，id 降序（最新在前）；字段与公开列表完全一致
// （withOwner 出口，本接口 is_owner 恒为 true；author_id 仍绝不输出）
// 独立接口而非给公开列表加作者筛选参数：公开接口若能按作者列举，等于把匿名帖的真实作者对出去
// 游标约定同公开列表 sort=new：cursor = 上一页最后一条帖子的 id，向前翻页；非法 cursor → 1001
// 注册顺序必须在 GET /:id 之前，否则 /mine 会被 /:id 吞掉
router.get('/mine', auth, (req, res, next) => {
  try {
    const { cursor } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    let sql = POST_SELECT + ' AND p.author_id = ?';
    const params = [req.user.uid];
    if (cursor !== undefined) {
      if (!Number.isInteger(Number(cursor))) throw new ApiError(1001);
      sql += ' AND p.id < ?';
      params.push(Number(cursor));
    }
    sql += ' ORDER BY p.id DESC LIMIT ?';
    params.push(limit + 1);
    const rows = db.prepare(sql).all(...params);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((r) => withOwner(req, r));
    ok(res, { items, next_cursor: hasMore ? String(items[items.length - 1].id) : null });
  } catch (err) {
    next(err);
  }
});

// GET /api/posts/:id → 脱敏后的 post；详情被打开即浏览量原子 +1（UPDATE RETURNING 直取新值，不防刷）
router.get('/:id', optionalAuth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const row = db.prepare(`${POST_SELECT} AND p.id = ?`).get(id);
    if (!row) throw new ApiError(1001, '帖子不存在');
    let bumped;
    try {
      bumped = db
        .prepare('UPDATE posts SET view_count = view_count + 1 WHERE id = ? RETURNING view_count')
        .get(id);
    } catch (e) {
      // 兼容不支持 RETURNING 的 SQLite 构建：单条 UPDATE 本身原子，回退两步取新值
      db.prepare('UPDATE posts SET view_count = view_count + 1 WHERE id = ?').run(id);
      bumped = db.prepare('SELECT view_count FROM posts WHERE id = ?').get(id);
    }
    if (bumped && typeof bumped.view_count === 'number') row.view_count = bumped.view_count;
    ok(res, withOwner(req, row));
  } catch (err) {
    next(err);
  }
});

// POST /api/posts body{zone_id,title,content,is_anonymous,images?}
router.post('/', auth, (req, res, next) => {
  try {
    const { zone_id, title, content, is_anonymous, images } = req.body || {};
    const zid = Number(zone_id);
    if (!Number.isInteger(zid) || typeof title !== 'string' || !title.trim() ||
        typeof content !== 'string' || !content.trim()) throw new ApiError(1001);
    if (title.trim().length > 100) throw new ApiError(1001, '标题不能超过100个字符');
    if (content.trim().length > 5000) throw new ApiError(1001, '正文不能超过5000个字符');
    if (!db.prepare('SELECT id FROM zones WHERE id = ?').get(zid)) throw new ApiError(1001, '分区不存在');
    const imagesJson = parsePostImages(images); // 帖子配图 ≤3 张（上传端点产出链接，选填）
    const anon = is_anonymous ? 1 : 0;
    const info = db
      .prepare('INSERT INTO posts (zone_id, author_id, is_anonymous, title, content, images) VALUES (?, ?, ?, ?, ?, ?)')
      .run(zid, req.user.uid, anon, title.trim(), content.trim(), imagesJson);
    const row = db.prepare(`${POST_SELECT} AND p.id = ?`).get(info.lastInsertRowid);
    ok(res, sanitizePost(row));
  } catch (err) {
    next(err);
  }
});

// DELETE /api/posts/:id 仅作者可删，软删
router.delete('/:id', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const post = db.prepare('SELECT * FROM posts WHERE id = ? AND is_deleted = 0').get(id);
    if (!post) throw new ApiError(1001, '帖子不存在');
    if (post.author_id !== req.user.uid) throw new ApiError(4001);
    db.prepare('UPDATE posts SET is_deleted = 1 WHERE id = ?').run(id);
    ok(res, { deleted: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
