// 双向评价模块路由（S3 C3）：完成态挂评价 + 信誉聚合
// 契约：HTTP 恒 200，{code,message,data}；cursor 分页（id DESC）
// 防重：UNIQUE(kind, ref_id, from_user) DB 层兜底，端点事务内先查后插双保险，冲突一律 1001
// 身份：from_user/to_user 一律服务端按单据关系（发布者/接单者、发布者/accepted 意向人）计算，绝不信客户端
// 出口：只出昵称/头像等展示字段，绝不出 user id 等内部标识（同 sanitize.js 全站口径）
'use strict';
const express = require('express');
const db = require('../db/index');
const { ok, ApiError } = require('../middleware/resp');
const { auth } = require('../middleware/auth');

const router = express.Router();

const KINDS = ['errand', 'trade'];

// 评价留言合规词表：公开可见内容，沿用跑腿词表口径（禁中介化/刷单/学术不端/违法内容），命中 5601
const COMMENT_BLACKLIST = /中介|刷单|代刷|代考|代课|代签到|代写|色情|赌博|毒品|诈骗|枪支|迷药/;

// 严格整数解析（照 trade.js parseStrictInt：拒绝 1e2/4.0/+1/空格 等宽松形态）
function parseStrictInt(v, label) {
  const s = String(v);
  if (!/^\d+$/.test(s)) throw new ApiError(1001, `${label}须为整数`);
  return Number(s);
}

// 评价行出库：from_user 只出昵称/头像
function sanitizeReview(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    ref_id: row.ref_id,
    rating: row.rating,
    comment: row.comment ?? null,
    created_at: row.created_at,
    from_user: { nickname: row.from_nickname ?? null, avatar: row.from_avatar ?? null },
  };
}

// ========== 1. POST /api/reviews 提交评价（auth）body{kind,ref_id,rating,comment?} ==========
// errand：订单须 completed，评价人为发布者或接单者，对方为另一角色
// trade：发布须 completed，评价人为发布者或 accepted 意向人，对方为另一角色
router.post('/reviews', auth, (req, res, next) => {
  try {
    const body = req.body || {};
    const kind = String(body.kind || '');
    if (!KINDS.includes(kind)) throw new ApiError(1001, 'kind 须为 errand 或 trade');
    const refId = parseStrictInt(body.ref_id, 'ref_id');
    const rating = parseStrictInt(body.rating, 'rating');
    if (rating < 1 || rating > 5) throw new ApiError(1001, 'rating 须为 1-5 的整数');

    let comment = null;
    if (body.comment !== undefined && body.comment !== null && body.comment !== '') {
      if (typeof body.comment !== 'string' || body.comment.length > 200) {
        throw new ApiError(1001, '留言不能超过200个字符');
      }
      comment = body.comment;
      if (COMMENT_BLACKLIST.test(comment)) throw new ApiError(5601);
    }

    let created = null;
    db.transaction(() => {
      let toUser = null;
      if (kind === 'errand') {
        const order = db.prepare('SELECT * FROM errand_orders WHERE id = ?').get(refId);
        if (!order) throw new ApiError(1001, '订单不存在');
        // 校验顺序照 errand.js 既有口径：身份(4001)先于状态(1001)
        const isPublisher = order.publisher_id === req.user.uid;
        const isAcceptor = order.acceptor_id != null && order.acceptor_id === req.user.uid;
        if (!isPublisher && !isAcceptor) throw new ApiError(4001, '只有订单双方可以评价');
        if (order.status !== 'completed') throw new ApiError(1001, '订单完成后才能评价');
        if (order.acceptor_id == null) throw new ApiError(1001, '该订单没有可评价的对象');
        toUser = isPublisher ? order.acceptor_id : order.publisher_id;
      } else {
        const listing = db.prepare('SELECT * FROM trade_listings WHERE id = ?').get(refId);
        if (!listing) throw new ApiError(1001, '发布不存在');
        // 校验顺序照 trade.js 既有口径：身份(4001)先于状态(1001)
        const intent = db
          .prepare("SELECT id, user_id FROM trade_intents WHERE listing_id = ? AND status = 'accepted'")
          .get(refId);
        const isPublisher = listing.publisher_id === req.user.uid;
        const isOfferer = !!intent && intent.user_id === req.user.uid;
        if (!isPublisher && !isOfferer) throw new ApiError(4001, '只有交易双方可以评价');
        if (listing.status !== 'completed') throw new ApiError(1001, '交易完成后才能评价');
        if (!intent) throw new ApiError(1001, '该交易没有可评价的对象');
        toUser = isPublisher ? intent.user_id : listing.publisher_id;
      }

      const dup = db
        .prepare('SELECT id FROM reviews WHERE kind = ? AND ref_id = ? AND from_user = ?')
        .get(kind, refId, req.user.uid);
      if (dup) throw new ApiError(1001, '你已评价过对方');

      const info = db
        .prepare('INSERT INTO reviews (kind, ref_id, from_user, to_user, rating, comment) VALUES (?, ?, ?, ?, ?, ?)')
        .run(kind, refId, req.user.uid, toUser, rating, comment);
      created = db.prepare('SELECT * FROM reviews WHERE id = ?').get(info.lastInsertRowid);
    });

    ok(res, sanitizeReview({ ...created, from_nickname: null, from_avatar: null }));
  } catch (err) {
    // UNIQUE 兜底：并发重复评价不允许冒 5000
    if (err && typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT')) {
      return next(new ApiError(1001, '你已评价过对方'));
    }
    return next(err);
  }
});

// ========== 2. GET /api/reviews/mine?kind=&ref_id= 我对该单据的评价状态（auth） ==========
// 详情页「已评过隐藏」依据：reviewed=false 出「评价对方」入口，true 隐藏
router.get('/reviews/mine', auth, (req, res, next) => {
  try {
    const kind = String(req.query.kind || '');
    if (!KINDS.includes(kind)) throw new ApiError(1001, 'kind 须为 errand 或 trade');
    const refId = parseStrictInt(req.query.ref_id, 'ref_id');
    const row = db
      .prepare('SELECT * FROM reviews WHERE kind = ? AND ref_id = ? AND from_user = ?')
      .get(kind, refId, req.user.uid);
    ok(res, { reviewed: !!row, review: row ? sanitizeReview({ ...row, from_nickname: null, from_avatar: null }) : null });
  } catch (err) {
    next(err);
  }
});

// ========== 3. GET /api/users/:id/reviews 某用户信誉聚合（公开，游客可看） ==========
// → {avg_rating, count, items, next_cursor}；avg_rating 一位小数，无评价时 null
router.get('/users/:id/reviews', (req, res, next) => {
  try {
    const uid = parseStrictInt(req.params.id, 'id');
    if (!db.prepare('SELECT id FROM users WHERE id = ?').get(uid)) throw new ApiError(1001, '用户不存在');

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    let sql = `
      SELECT r.*, u.nickname AS from_nickname, u.avatar AS from_avatar
      FROM reviews r JOIN users u ON u.id = r.from_user
      WHERE r.to_user = ?`;
    const params = [uid];
    if (req.query.cursor !== undefined) {
      const cursor = parseStrictInt(req.query.cursor, 'cursor');
      sql += ' AND r.id < ?';
      params.push(cursor);
    }
    sql += ' ORDER BY r.id DESC LIMIT ?';
    params.push(limit + 1);

    const agg = db
      .prepare('SELECT COUNT(*) AS count, AVG(rating) AS avg FROM reviews WHERE to_user = ?')
      .get(uid);
    const rows = db.prepare(sql).all(...params);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(sanitizeReview);
    ok(res, {
      avg_rating: agg.avg == null ? null : Math.round(agg.avg * 10) / 10,
      count: agg.count,
      items,
      next_cursor: hasMore ? String(items[items.length - 1].id) : null,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
