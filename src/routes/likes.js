'use strict';
const express = require('express');
const db = require('../db/index');
const { ok, ApiError } = require('../middleware/resp');
const { auth } = require('../middleware/auth');

const router = express.Router({ mergeParams: true });

// 点赞状态 + 计数（ likes 表 UNIQUE(user_id,post_id) 保证幂等 ）
function likeState(postId, uid) {
  const liked = !!db.prepare('SELECT id FROM likes WHERE user_id = ? AND post_id = ?').get(uid, postId);
  const post = db.prepare('SELECT like_count FROM posts WHERE id = ?').get(postId);
  return { liked, like_count: post ? post.like_count : 0 };
}

// POST /api/posts/:id/like
router.post('/', auth, (req, res, next) => {
  try {
    const postId = Number(req.params.id);
    if (!Number.isInteger(postId)) throw new ApiError(1001);
    const post = db.prepare('SELECT id FROM posts WHERE id = ? AND is_deleted = 0').get(postId);
    if (!post) throw new ApiError(1001, '帖子不存在');
    const info = db
      .prepare('INSERT OR IGNORE INTO likes (user_id, post_id) VALUES (?, ?)')
      .run(req.user.uid, postId);
    if (info.changes > 0) {
      db.prepare('UPDATE posts SET like_count = like_count + 1 WHERE id = ?').run(postId);
    }
    ok(res, likeState(postId, req.user.uid));
  } catch (err) {
    next(err);
  }
});

// DELETE /api/posts/:id/like
router.delete('/', auth, (req, res, next) => {
  try {
    const postId = Number(req.params.id);
    if (!Number.isInteger(postId)) throw new ApiError(1001);
    const post = db.prepare('SELECT id FROM posts WHERE id = ? AND is_deleted = 0').get(postId);
    if (!post) throw new ApiError(1001, '帖子不存在');
    const info = db.prepare('DELETE FROM likes WHERE user_id = ? AND post_id = ?').run(req.user.uid, postId);
    if (info.changes > 0) {
      db.prepare('UPDATE posts SET like_count = MAX(like_count - 1, 0) WHERE id = ?').run(postId);
    }
    ok(res, likeState(postId, req.user.uid));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
