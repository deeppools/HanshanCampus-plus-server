'use strict';
const express = require('express');
const db = require('../db/index');
const { ok } = require('../middleware/resp');

const router = express.Router();

// GET /api/topics/hot query{limit=10} → [{post_id,title,score}]
// 热榜不建表，SQL 派生：
//   score = (like_count*3 + comment_count*2) / (1 + days)^1
//   其中 days = 距今天数（julianday 差），时衰分母按 7 天半衰周期线性增长：
//   帖子每存在 7 天，热度衰减为原来的一半左右（除以 1 + days/7）。
router.get('/hot', (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const rows = db
      .prepare(
        `SELECT p.id AS post_id, p.title,
                ROUND((p.like_count * 3 + p.comment_count * 2) / (1 + MAX(julianday('now','localtime') - julianday(p.created_at), 0) / 7.0), 2) AS score
         FROM posts p
         WHERE p.is_deleted = 0
         ORDER BY score DESC, p.id DESC
         LIMIT ?`
      )
      .all(limit);
    ok(res, rows);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
