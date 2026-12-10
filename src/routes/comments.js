'use strict';
const express = require('express');
const db = require('../db/index');
const { ok, ApiError } = require('../middleware/resp');
const { auth } = require('../middleware/auth');
const { sanitizeComment } = require('../utils/sanitize');

const router = express.Router({ mergeParams: true });

const COMMENT_SELECT = `
  SELECT c.*, u.nickname AS author_nickname, u.avatar AS author_avatar,
         p.id AS p_id, p.content AS parent_content, pu.nickname AS parent_author_nickname
  FROM comments c
  JOIN users u ON u.id = c.author_id
  LEFT JOIN comments p ON p.id = c.parent_id
  LEFT JOIN users pu ON pu.id = p.author_id`;

// GET /api/posts/:id/comments query{cursor,limit} → 两级结构（parent_id 指向顶层评论）
router.get('/', (req, res, next) => {
  try {
    const postId = Number(req.params.id);
    if (!Number.isInteger(postId)) throw new ApiError(1001);
    if (!db.prepare('SELECT id FROM posts WHERE id = ? AND is_deleted = 0').get(postId)) {
      throw new ApiError(1001, '帖子不存在');
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const cursor = req.query.cursor;
    let sql = `${COMMENT_SELECT} WHERE c.post_id = ?`;
    const params = [postId];
    if (cursor !== undefined) {
      if (!Number.isInteger(Number(cursor))) throw new ApiError(1001);
      sql += ' AND c.id < ?';
      params.push(Number(cursor));
    }
    sql += ' ORDER BY c.id ASC LIMIT ?';
    params.push(limit + 1);
    const rows = db.prepare(sql).all(...params);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(sanitizeComment);
    ok(res, { items, next_cursor: hasMore ? String(items[items.length - 1].id) : null });
  } catch (err) {
    next(err);
  }
});

// POST /api/posts/:id/comments body{content,parent_id?} → 评论 v1 实名
router.post('/', auth, (req, res, next) => {
  try {
    const postId = Number(req.params.id);
    if (!Number.isInteger(postId)) throw new ApiError(1001);
    const { content, parent_id } = req.body || {};
    if (typeof content !== 'string' || !content.trim()) throw new ApiError(1001);
    if (content.trim().length > 1000) throw new ApiError(1001, '评论不能超过1000个字符');

    const post = db.prepare('SELECT id FROM posts WHERE id = ? AND is_deleted = 0').get(postId);
    if (!post) throw new ApiError(1001, '帖子不存在');

    let pid = null;
    if (parent_id !== undefined && parent_id !== null) {
      pid = Number(parent_id);
      if (!Number.isInteger(pid)) throw new ApiError(1001);
      const parent = db
        .prepare('SELECT id, parent_id FROM comments WHERE id = ? AND post_id = ?')
        .get(pid, postId);
      if (!parent) throw new ApiError(1001, '父评论不存在');
      if (parent.parent_id !== null) throw new ApiError(1001, '仅支持两级评论'); // 不允许楼中楼再嵌套
    }

    const info = db
      .prepare('INSERT INTO comments (post_id, author_id, parent_id, content) VALUES (?, ?, ?, ?)')
      .run(postId, req.user.uid, pid, content.trim());
    db.prepare('UPDATE posts SET comment_count = comment_count + 1 WHERE id = ?').run(postId);
    const row = db.prepare(`${COMMENT_SELECT} WHERE c.id = ?`).get(info.lastInsertRowid);
    ok(res, sanitizeComment(row));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
