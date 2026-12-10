// 交易模块路由：11 端点（挂售 sell / 求购 want 双模式共用一套 API）
// 契约：HTTP 恒 200，{code,message,data}；cursor 分页（id DESC）；状态机非法流转一律 1001
// 并发安全：所有写操作在 db.transaction(fn) 内完成（调用即执行），先重读再条件 UPDATE + changes===1；
//           同一 listing 至多一个 accepted 意向由「同步事务 + 事务内重读 + 双向条件 UPDATE + 局部唯一索引」四道防线保证
// 合规：平台不碰钱（price/budget 仅展示，无任何支付/托管端点）；手机号仅在意向被接受后双方互见
'use strict';
const express = require('express');
const db = require('../db/index');
const { ok, ApiError } = require('../middleware/resp');
const { auth, optionalAuth } = require('../middleware/auth');
const {
  sanitizeTradeListItem,
  sanitizeTradeListing,
  sanitizeTradeIntent,
} = require('../utils/sanitize');
const { UPLOAD_URL_RE } = require('./uploads');
const { awardPoints } = require('../utils/points');

const router = express.Router();

// 交易专用违规词表（禁止复用拼车/跑腿词表：拼车禁「加价/收费」、跑腿禁「代购」，会误伤交易本体）
// 设计原则：
// 1) 只禁「违禁品 + 黑产话术 + 学术不端 + 导流」，绝不禁交易本体词（价格/预算/成色/面交/议价/可刀/二手/闲置）；
// 2) 一律用复合词，禁止单字禁：「刀」在二手语境是砍价黑话，「酒」会误伤「酒店」，「药」会误伤「药学教材」；
// 3) 命中抛 ApiError(5601)，message 沿用 resp.js 现有「备注含违规表述」（不改 resp.js）
const TRADE_BLACKLIST = new RegExp(
  [
    '管制刀具', '弹簧刀', '匕首', '砍刀', '仿真枪', '枪支', '弹药',
    '毒品', '迷药', '违禁药', '处方药', '药品代购',
    '香烟', '卷烟', '电子烟', '烟弹', '白酒', '啤酒', '红酒', '洋酒', '烟酒',
    '假证', '假章', '办证', '刻章', '伪造证件',
    '代写', '代考', '替考', '代上课', '代签到', '论文代写',
    '黄牛', '代购', '加价转卖', '倒卖', '套现', '洗钱',
    '色情', '赌博', '诈骗', '网络贷款',
    '加微信', '加VX', '微信号码', // 防止在描述里绕开「手机号 accepted 后互见」的门禁
  ].join('|'),
  'i'
); // i：让「加vx / 加Vx」同样命中（中文不受影响）

const TRADE_MODES = ['sell', 'want'];
const TRADE_CATEGORIES = ['book', 'digital', 'daily', 'sports', 'other'];
const TRADE_CONDITIONS = ['new', 'like_new', 'light_used', 'used'];
const TRADE_STATUSES = ['active', 'dealing', 'completed', 'cancelled'];

// 发布全量查询（LEFT JOIN 出 accepted 意向与双方用户，照 carpool TRIP_SELECT / errand ORDER_SELECT 模式）；
// 原始行含 publisher_phone / accepted_phone 等敏感字段，出口必须过 sanitizeTradeListing，绝不允许直接外泄。
// WHERE 里绝不能出现 au.id = ? 之类，否则会过滤掉没有 accepted 意向的行
const LISTING_SELECT = `
  SELECT l.*, loc.name AS meetup_name,
         pu.nickname AS publisher_nickname, pu.avatar AS publisher_avatar, pu.phone AS publisher_phone,
         ai.id AS accepted_intent_id, ai.user_id AS accepted_user_id,
         ai.accepted_at AS accepted_intent_at,
         au.nickname AS accepted_nickname, au.avatar AS accepted_avatar, au.phone AS accepted_phone
  FROM trade_listings l
  JOIN trade_locations loc ON loc.id = l.meetup_location_id
  JOIN users pu ON pu.id = l.publisher_id
  LEFT JOIN trade_intents ai ON ai.listing_id = l.id AND ai.status = 'accepted'
  LEFT JOIN users au ON au.id = ai.user_id`;

const INTENT_SELECT = `
  SELECT i.*, u.nickname AS user_nickname, u.avatar AS user_avatar, u.phone AS user_phone
  FROM trade_intents i JOIN users u ON u.id = i.user_id`;

function checkText(...texts) {
  for (const t of texts) {
    if (typeof t === 'string' && TRADE_BLACKLIST.test(t)) {
      throw new ApiError(5601);
    }
  }
}

// 选填文本：缺省/null 放行；非空时须为 string 且不超长
function checkOptionalText(v, maxLen, label) {
  if (v === undefined || v === null) return;
  if (typeof v !== 'string' || v.length > maxLen) {
    throw new ApiError(1001, `${label}不能超过${maxLen}个字符`);
  }
}

// 「有值」判定：'' 视为未填（前端空输入框常传空串）
const has = (v) => v !== undefined && v !== null && v !== '';

// 严格整数解析：只接受纯十进制数字串，拒绝 1e2 / 4.0 / +1 / 空格 / 负数 / 空串等宽松形态。
// 契约 §5.3 要求 cursor 等数值参数非整数一律 1001，不能用 Number() 强转（Number('1e2')===100）。
function parseStrictInt(v, label) {
  const s = String(v);
  if (!/^\d+$/.test(s)) throw new ApiError(1001, `${label}须为整数`);
  return Number(s);
}

// 整数校验：严格解析 + 区间（拒绝布尔/小数/指数/带符号/空白）
function intInRange(v, min, max, label) {
  const n = parseStrictInt(v, label);
  if (n < min || n > max) {
    throw new ApiError(1001, `${label}须为 ${min}-${max} 的整数`);
  }
  return n;
}

// S2 商品图（选填，≤3 张）：元素必须是本服务 /api/uploads 产出形态（/uploads/<24hex>.<jpg|png|webp>），
// 去重后 JSON 数组字符串落库；去重后仍 >3 张即拒绝；空数组视为未传。拒绝任何外链/相对路径——静默忽略会掩盖前端 bug
function parseImages(v) {
  if (v === undefined || v === null || v === '') return null;
  if (!Array.isArray(v) || v.some((u) => typeof u !== 'string')) {
    throw new ApiError(1001, 'images 须为图片链接数组');
  }
  const urls = [];
  for (const u of v) {
    if (!UPLOAD_URL_RE.test(u)) throw new ApiError(1001, '商品图链接不合法');
    if (!urls.includes(u)) urls.push(u);
  }
  if (urls.length > 3) throw new ApiError(1001, '商品图最多 3 张');
  return urls.length ? JSON.stringify(urls) : null;
}

// 双模式字段互斥（后端唯一入口，不散落在各端点；绝不「传了就丢」——静默忽略会让前端 bug 无法暴露）
function assertModeFields(mode, b) {
  if (mode === 'sell') {
    if (!has(b.price)) throw new ApiError(1001, '挂售必须填写价格');
    if (!has(b.condition)) throw new ApiError(1001, '挂售必须选择成色');
    if (has(b.budget_min) || has(b.budget_max)) throw new ApiError(1001, '挂售不能填写预算');
  } else {
    if (!has(b.budget_min) || !has(b.budget_max)) throw new ApiError(1001, '求购必须填写预算区间');
    if (has(b.price) || has(b.condition)) throw new ApiError(1001, '求购不能填写价格或成色');
  }
}

// 发布内部读取（含地点/发布者/accepted 意向）
function getListingFull(id) {
  return db.prepare(`${LISTING_SELECT} WHERE l.id = ?`).get(id);
}

// 发布者查看的意向列表：pending 置顶 → accepted → rejected/withdrawn；
// phone 仅 accepted 且 listing 处于 dealing/completed 时输出（pending 候选人绝无手机号）
// close_reason：发布者可查看意向人被拒/放弃时填写的原因（仅 owner 列表内可见，列表/他人/未登录均不输出）
function listIntentsForOwner(listingId, listingStatus) {
  const live = ['dealing', 'completed'].includes(listingStatus);
  return db
    .prepare(
      `${INTENT_SELECT} WHERE i.listing_id = ?
       ORDER BY CASE i.status WHEN 'pending' THEN 0 WHEN 'accepted' THEN 1 ELSE 2 END, i.id ASC`
    )
    .all(listingId)
    .map((r) =>
      sanitizeTradeIntent(r, {
        withUser: true,
        showPhone: r.status === 'accepted' && live,
        withCloseReason: true,
      })
    );
}

// 详情构造（唯一出口）：is_owner / is_offerer / my_intent / can_intent 全部服务端用 JWT uid 计算
function buildDetail(id, uid) {
  const row = getListingFull(id);
  if (!row) return null;
  const is_owner = !!uid && row.publisher_id === uid;
  const is_offerer =
    !!uid &&
    !is_owner &&
    row.accepted_user_id != null &&
    row.accepted_user_id === uid &&
    ['dealing', 'completed'].includes(row.status);

  let my_intent = null;
  if (uid && !is_owner) {
    my_intent = db
      .prepare('SELECT * FROM trade_intents WHERE listing_id = ? AND user_id = ?')
      .get(id, uid) || null;
  }
  // can_intent 只用于前端是否展示主 CTA，真正权限判断在各写端点（前端隐藏不等于安全）
  const can_intent =
    !!uid && !is_owner && row.status === 'active' &&
    (!my_intent || ['rejected', 'withdrawn'].includes(my_intent.status));

  const intents = is_owner ? listIntentsForOwner(id, row.status) : null;
  return {
    ...sanitizeTradeListing(row, { is_owner, is_offerer, my_intent, intents }),
    can_intent,
  };
}

// 分页参数统一解析：limit 默认 10、1-50 收敛（0 收敛为 1）；limit/cursor 须为严格整数，否则 1001
function parsePaging(query) {
  let limit = 10;
  if (query.limit !== undefined) {
    limit = Math.min(Math.max(parseStrictInt(query.limit, 'limit'), 1), 50);
  }
  let cursor = null;
  if (query.cursor !== undefined) {
    cursor = parseStrictInt(query.cursor, 'cursor');
  }
  return { limit, cursor };
}

// ========== 1. GET /api/trade/locations 公开：面交点按 type 分组 ==========
router.get('/locations', (_req, res, next) => {
  try {
    const rows = db
      .prepare('SELECT id, type, name, sort FROM trade_locations ORDER BY type ASC, sort ASC, id ASC')
      .all();
    ok(res, {
      gate: rows.filter((r) => r.type === 'gate'),
      teaching: rows.filter((r) => r.type === 'teaching'),
      dorm: rows.filter((r) => r.type === 'dorm'),
      life: rows.filter((r) => r.type === 'life'),
    });
  } catch (err) {
    next(err);
  }
});

// ========== 2. GET /api/trade/listings 广场列表：query{mode?,category?,status?,meetup_id?,cursor?,limit?} ==========
// 只支持 id DESC 单排序（不做多字段复合游标，规避「格式合法但语义非法」的坑）
router.get('/listings', optionalAuth, (req, res, next) => {
  try {
    const { limit, cursor } = parsePaging(req.query);
    const { mode, category, status, meetup_id } = req.query;

    if (mode !== undefined && !TRADE_MODES.includes(String(mode))) throw new ApiError(1001, 'mode 须为 sell 或 want');
    if (category !== undefined && !TRADE_CATEGORIES.includes(String(category))) throw new ApiError(1001, 'category 不合法');
    if (status !== undefined && !TRADE_STATUSES.includes(String(status))) throw new ApiError(1001, 'status 不合法');

    let sql = `${LISTING_SELECT} WHERE 1=1`;
    const params = [];
    if (mode !== undefined) {
      sql += ' AND l.mode = ?';
      params.push(String(mode));
    }
    if (category !== undefined) {
      sql += ' AND l.category = ?';
      params.push(String(category));
    }
    if (status !== undefined) {
      sql += ' AND l.status = ?';
      params.push(String(status));
    }
    if (meetup_id !== undefined) {
      sql += ' AND l.meetup_location_id = ?';
      params.push(parseStrictInt(meetup_id, 'meetup_id'));
    }
    if (cursor !== null) {
      sql += ' AND l.id < ?';
      params.push(cursor);
    }
    sql += ' ORDER BY l.id DESC LIMIT ?';
    params.push(limit + 1);

    const rows = db.prepare(sql).all(...params);
    const hasMore = rows.length > limit;
    const items = rows
      .slice(0, limit)
      .map((r) => sanitizeTradeListItem(r, { is_owner: !!req.user && r.publisher_id === req.user.uid }));
    ok(res, { items, next_cursor: hasMore ? String(items[items.length - 1].id) : null });
  } catch (err) {
    next(err);
  }
});

// ========== 3. POST /api/trade/listings 发布（auth，同一 POST 按 mode 分支） ==========
router.post('/listings', auth, (req, res, next) => {
  try {
    const b = req.body || {};
    const mode = String(b.mode);

    // 校验顺序：参数格式/长度 → 枚举 → 字段互斥 → 数值边界 → 资源存在 → 违规词 → 事务
    if (!TRADE_MODES.includes(mode)) throw new ApiError(1001, 'mode 须为 sell 或 want');
    if (typeof b.title !== 'string') throw new ApiError(1001, '标题不能为空');
    const title = b.title.trim();
    if (title.length < 2 || title.length > 40) throw new ApiError(1001, '标题须为 2-40 个字符');
    if (!TRADE_CATEGORIES.includes(String(b.category))) throw new ApiError(1001, 'category 不合法');
    assertModeFields(mode, b);

    let price = null;
    let condition = null;
    let budgetMin = null;
    let budgetMax = null;
    if (mode === 'sell') {
      if (!TRADE_CONDITIONS.includes(String(b.condition))) throw new ApiError(1001, 'condition 不合法');
      price = intInRange(b.price, 1, 99999, '价格');
      condition = String(b.condition);
    } else {
      budgetMin = intInRange(b.budget_min, 1, 99999, '预算下限');
      budgetMax = intInRange(b.budget_max, 1, 99999, '预算上限');
      if (budgetMax < budgetMin) throw new ApiError(1001, '预算上限不能小于下限');
    }

    const meetupId = parseStrictInt(b.meetup_location_id, '面交点');

    checkOptionalText(b.description, 500, '描述');
    checkText(title, b.description); // 合规：发布内容过交易专用词表
    const imagesJson = parseImages(b.images); // S2：商品图 ≤3 张（上传端点产出链接）

    if (!db.prepare('SELECT id FROM trade_locations WHERE id = ?').get(meetupId)) {
      throw new ApiError(1001, '面交点不存在');
    }

    const result = db.transaction(() =>
      db
        .prepare(
          `INSERT INTO trade_listings
             (publisher_id, mode, title, category, price, budget_min, budget_max, condition, description, images, meetup_location_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          req.user.uid,
          mode,
          title,
          String(b.category),
          price,
          budgetMin,
          budgetMax,
          condition,
          has(b.description) ? b.description : null,
          imagesJson,
          meetupId
        )
    );
    ok(res, buildDetail(result.lastInsertRowid, req.user.uid));
  } catch (err) {
    next(err);
  }
});

// ========== 4. GET /api/trade/listings/:id 详情（optionalAuth，按身份脱敏） ==========
router.get('/listings/:id', optionalAuth, (req, res, next) => {
  try {
    const id = parseStrictInt(req.params.id, 'id');
    const data = buildDetail(id, req.user?.uid); // 未登录 uid=undefined → 全脱敏
    if (!data) throw new ApiError(1001, '发布不存在');
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ========== 5. POST /api/trade/listings/:id/intents 提交意向（auth） ==========
// 规则：不能对自己的发布提交；status 必须 active；同一 listing 同 user 同时仅一个 pending/accepted
// 被 rejected/withdrawn 后可重新提交 → 复用 UNIQUE(listing_id,user_id) 那行 UPDATE 回 pending
router.post('/listings/:id/intents', auth, (req, res, next) => {
  try {
    const id = parseStrictInt(req.params.id, 'id');
    const { message } = req.body || {};
    checkOptionalText(message, 100, '意向留言');
    checkText(message);

    db.transaction(() => {
      const listing = db.prepare('SELECT * FROM trade_listings WHERE id = ?').get(id); // ① 先重读
      if (!listing) throw new ApiError(1001, '发布不存在');
      if (listing.publisher_id === req.user.uid) throw new ApiError(4001, '不能对自己的发布提交意向');
      if (listing.status !== 'active') throw new ApiError(1001, '该发布已不在可提交意向的状态');

      const existed = db
        .prepare('SELECT * FROM trade_intents WHERE listing_id = ? AND user_id = ?')
        .get(id, req.user.uid);
      const msg = has(message) ? message : null;
      if (existed) {
        if (['pending', 'accepted'].includes(existed.status)) throw new ApiError(1001, '你已提交过意向');
        // rejected/withdrawn：复用原行回到 pending，重置历史时刻与原因，刷新留言/时间
        const info = db
          .prepare(
            `UPDATE trade_intents
                SET status = 'pending', message = ?, created_at = datetime('now','localtime'),
                    accepted_at = NULL, resolved_at = NULL, close_reason = NULL
              WHERE id = ? AND status IN ('rejected','withdrawn')`
          )
          .run(msg, existed.id);
        if (info.changes !== 1) throw new ApiError(1001, '你已提交过意向');
      } else {
        db.prepare('INSERT INTO trade_intents (listing_id, user_id, message, status) VALUES (?, ?, ?, ?)').run(
          id,
          req.user.uid,
          msg,
          'pending'
        );
      }
    });

    ok(res, buildDetail(id, req.user.uid));
  } catch (err) {
    // UNIQUE(listing_id,user_id) 兜底：并发重复提交不允许冒 5000
    if (err && typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT')) {
      return next(new ApiError(1001, '你已提交过意向'));
    }
    return next(err);
  }
});

// ========== 6. POST /api/trade/intents/:id/accept 发布者接受意向（→ dealing） ==========
// 四道防线：① 事务内先重读 ② listing 条件 UPDATE（仅 active）③ intent 条件 UPDATE（仅 pending）
//           ④ 局部唯一索引 uniq_trade_intents_accepted 兜底
router.post('/intents/:id/accept', auth, (req, res, next) => {
  try {
    const intentId = parseStrictInt(req.params.id, 'id');

    let listingId = null;
    db.transaction(() => {
      const intent = db.prepare('SELECT * FROM trade_intents WHERE id = ?').get(intentId); // ① 事务内先重读
      if (!intent) throw new ApiError(1001, '意向不存在');
      const listing = db.prepare('SELECT * FROM trade_listings WHERE id = ?').get(intent.listing_id);
      if (!listing) throw new ApiError(1001, '发布不存在');
      if (listing.publisher_id !== req.user.uid) throw new ApiError(4001);
      if (listing.status !== 'active') throw new ApiError(1001, '该发布已不在可接受意向的状态');
      if (intent.status !== 'pending') throw new ApiError(1001, '该意向已处理');
      listingId = listing.id;

      // ② 并发闸门：只允许一次 active → dealing
      const gate = db
        .prepare(
          "UPDATE trade_listings SET status = 'dealing', dealing_at = datetime('now','localtime') WHERE id = ? AND status = 'active'"
        )
        .run(listing.id);
      if (gate.changes !== 1) throw new ApiError(1001, '该发布状态已变化，请刷新后重试');

      // ③ 意向置 accepted（④ 局部唯一索引兜底）
      const acc = db
        .prepare(
          "UPDATE trade_intents SET status = 'accepted', accepted_at = datetime('now','localtime') WHERE id = ? AND status = 'pending'"
        )
        .run(intent.id);
      if (acc.changes !== 1) throw new ApiError(1001, '该意向已处理');

      // 同 listing 其余待处理意向自动拒绝，避免「待处理」悬挂
      db.prepare(
        "UPDATE trade_intents SET status = 'rejected', resolved_at = datetime('now','localtime') WHERE listing_id = ? AND status = 'pending' AND id <> ?"
      ).run(listing.id, intent.id);
    });

    // 事务外重查返回（owner 视角：accepted 对手手机号可见、intents 全量）
    ok(res, buildDetail(listingId, req.user.uid));
  } catch (err) {
    if (err && typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT')) {
      return next(new ApiError(1001, '该意向已处理'));
    }
    return next(err);
  }
});

// ========== 7. POST /api/trade/intents/:id/reject 发布者拒绝意向 ==========
router.post('/intents/:id/reject', auth, (req, res, next) => {
  try {
    const intentId = parseStrictInt(req.params.id, 'id');

    db.transaction(() => {
      const intent = db.prepare('SELECT * FROM trade_intents WHERE id = ?').get(intentId); // 先重读
      if (!intent) throw new ApiError(1001, '意向不存在');
      const listing = db.prepare('SELECT * FROM trade_listings WHERE id = ?').get(intent.listing_id);
      if (!listing) throw new ApiError(1001, '发布不存在');
      if (listing.publisher_id !== req.user.uid) throw new ApiError(4001);
      if (listing.status !== 'active') throw new ApiError(1001, '交易已开始或已结束');
      if (intent.status !== 'pending') throw new ApiError(1001, '该意向已处理');
      const info = db
        .prepare(
          "UPDATE trade_intents SET status = 'rejected', resolved_at = datetime('now','localtime') WHERE id = ? AND status = 'pending'"
        )
        .run(intentId);
      if (info.changes !== 1) throw new ApiError(1001, '该意向已处理');
    });
    ok(res, { intent: { id: intentId, status: 'rejected' }, listing_status: 'active' });
  } catch (err) {
    next(err);
  }
});

// ========== 8. DELETE /api/trade/intents/:id 意向人撤回（pending 免因）/ 放弃交易（accepted 必填原因→回 active） ==========
router.delete('/intents/:id', auth, (req, res, next) => {
  try {
    const intentId = parseStrictInt(req.params.id, 'id');
    const { reason } = req.body || {};

    let result = null;
    db.transaction(() => {
      const intent = db.prepare('SELECT * FROM trade_intents WHERE id = ?').get(intentId); // 先重读
      if (!intent) throw new ApiError(1001, '意向不存在');
      if (intent.user_id !== req.user.uid) throw new ApiError(4001);
      const listing = db.prepare('SELECT * FROM trade_listings WHERE id = ?').get(intent.listing_id);
      if (!listing) throw new ApiError(1001, '发布不存在');

      if (intent.status === 'pending') {
        // 撤回：无接触，免填原因，listing 不变。
        // reason 在本分支完全忽略（不校验、不落库）：选填字段绝不允许被词表反向阻断主操作
        const t1 = db
          .prepare(
            "UPDATE trade_intents SET status = 'withdrawn', close_reason = NULL, resolved_at = datetime('now','localtime') WHERE id = ? AND user_id = ? AND status = 'pending'"
          )
          .run(intentId, req.user.uid);
        if (t1.changes !== 1) throw new ApiError(1001, '该意向当前不可撤回');
        result = { intent: { id: intentId, status: 'withdrawn' }, listing_status: listing.status, released: false };
        return;
      }

      if (intent.status === 'accepted') {
        // 放弃交易：双方已互见手机号/可能已见面，原因必填且须过词表；两条 UPDATE 必须在同一事务
        checkOptionalText(reason, 100, '原因');
        checkText(reason);
        if (!has(reason) || reason.length < 1) throw new ApiError(1001, '放弃交易须填写原因');
        if (listing.status !== 'dealing') throw new ApiError(1001, '该发布当前状态不支持放弃交易');
        const t1 = db
          .prepare(
            "UPDATE trade_intents SET status = 'withdrawn', close_reason = ?, resolved_at = datetime('now','localtime') WHERE id = ? AND user_id = ? AND status = 'accepted'"
          )
          .run(reason, intentId, req.user.uid);
        if (t1.changes !== 1) throw new ApiError(1001, '该意向当前不可放弃');
        const t2 = db
          .prepare("UPDATE trade_listings SET status = 'active', dealing_at = NULL WHERE id = ? AND status = 'dealing'")
          .run(listing.id);
        if (t2.changes !== 1) throw new ApiError(1001, '发布状态已变化，请刷新');
        result = { intent: { id: intentId, status: 'withdrawn' }, listing_status: 'active', released: true };
        return;
      }

      // rejected / withdrawn 为终态
      throw new ApiError(1001, '该意向当前状态不支持该操作');
    });
    ok(res, result);
  } catch (err) {
    next(err);
  }
});

// ========== 9. POST /api/trade/listings/:id/complete 发布者确认成交（dealing → completed） ==========
// S3 C4：成交事务内双方（发布者 + accepted 意向人）各发 +5 积分（reason=trade_complete，ref=发布 id）；
//        积分为站内激励非真钱，货款仍当面线下自付（合规提示保留）
router.post('/listings/:id/complete', auth, (req, res, next) => {
  try {
    const id = parseStrictInt(req.params.id, 'id');

    db.transaction(() => {
      const listing = db.prepare('SELECT * FROM trade_listings WHERE id = ?').get(id); // 先重读
      if (!listing) throw new ApiError(1001, '发布不存在');
      if (listing.publisher_id !== req.user.uid) throw new ApiError(4001);
      if (listing.status !== 'dealing') throw new ApiError(1001, '该发布当前状态不支持确认成交');
      const info = db
        .prepare(
          "UPDATE trade_listings SET status = 'completed', completed_at = datetime('now','localtime') WHERE id = ? AND status = 'dealing'"
        )
        .run(id);
      if (info.changes !== 1) throw new ApiError(1001, '发布状态已变化，请刷新');
      const intent = db
        .prepare("SELECT user_id FROM trade_intents WHERE listing_id = ? AND status = 'accepted'")
        .get(id);
      awardPoints(listing.publisher_id, 'trade_complete', id);
      if (intent) awardPoints(intent.user_id, 'trade_complete', id);
    });
    const row = db.prepare('SELECT status, completed_at FROM trade_listings WHERE id = ?').get(id);
    ok(res, { status: row.status, completed_at: row.completed_at });
  } catch (err) {
    next(err);
  }
});

// ========== 10. DELETE /api/trade/listings/:id 下架 / 取消交易（仅发布者） ==========
// active：免填原因；dealing：必填原因（双方已互见手机号），accepted 意向保持 accepted 以保留历史
router.delete('/listings/:id', auth, (req, res, next) => {
  try {
    const id = parseStrictInt(req.params.id, 'id');
    const { reason } = req.body || {};
    checkOptionalText(reason, 100, '取消原因');
    checkText(reason);

    db.transaction(() => {
      const listing = db.prepare('SELECT * FROM trade_listings WHERE id = ?').get(id); // 先重读
      if (!listing) throw new ApiError(1001, '发布不存在');
      if (listing.publisher_id !== req.user.uid) throw new ApiError(4001);

      if (listing.status === 'active') {
        const info = db
          .prepare(
            "UPDATE trade_listings SET status = 'cancelled', cancelled_at = datetime('now','localtime'), cancel_reason = ? WHERE id = ? AND status = 'active'"
          )
          .run(has(reason) ? reason : null, id);
        if (info.changes !== 1) throw new ApiError(1001, '发布状态已变化，请刷新');
        // 剩余的待处理意向批量 rejected，不留悬挂
        db.prepare(
          "UPDATE trade_intents SET status = 'rejected', resolved_at = datetime('now','localtime') WHERE listing_id = ? AND status = 'pending'"
        ).run(id);
        return;
      }

      if (listing.status === 'dealing') {
        if (!has(reason)) throw new ApiError(1001, '交易中取消须填写原因');
        const info = db
          .prepare(
            "UPDATE trade_listings SET status = 'cancelled', cancelled_at = datetime('now','localtime'), cancel_reason = ? WHERE id = ? AND status = 'dealing'"
          )
          .run(reason, id);
        if (info.changes !== 1) throw new ApiError(1001, '发布状态已变化，请刷新');
        return;
      }

      // completed / cancelled 为终态
      throw new ApiError(1001, '该发布当前状态不支持该操作');
    });
    ok(res, { cancelled: true, status: 'cancelled' });
  } catch (err) {
    next(err);
  }
});

// ========== 11. GET /api/trade/my 我的交易：query{role:"publisher"|"intent",cursor?,limit?} ==========
// 两种 role 的 items 均不含 phone（手机号只在详情页按关系输出，统一审计口径）
router.get('/my', auth, (req, res, next) => {
  try {
    const role = req.query.role === undefined ? 'publisher' : String(req.query.role);
    if (!['publisher', 'intent'].includes(role)) throw new ApiError(1001, 'role 须为 publisher 或 intent');
    const { limit, cursor } = parsePaging(req.query);

    if (role === 'publisher') {
      let sql = `${LISTING_SELECT} WHERE l.publisher_id = ?`;
      const params = [req.user.uid];
      if (cursor !== null) {
        sql += ' AND l.id < ?';
        params.push(cursor);
      }
      sql += ' ORDER BY l.id DESC LIMIT ?';
      params.push(limit + 1);
      const rows = db.prepare(sql).all(...params);
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map((r) => sanitizeTradeListItem(r, { is_owner: true }));
      return ok(res, { items, next_cursor: hasMore ? String(items[items.length - 1].id) : null });
    }

    let sql = 'SELECT * FROM trade_intents WHERE user_id = ?';
    const params = [req.user.uid];
    if (cursor !== null) {
      sql += ' AND id < ?';
      params.push(cursor);
    }
    sql += ' ORDER BY id DESC LIMIT ?';
    params.push(limit + 1);
    const rows = db.prepare(sql).all(...params);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const items = page.map((it) => {
      const l = getListingFull(it.listing_id);
      return {
        intent: sanitizeTradeIntent(it, { withCloseReason: true }),
        listing: l ? sanitizeTradeListItem(l, { is_owner: false }) : null,
        is_offerer: it.status === 'accepted' && !!l && ['dealing', 'completed'].includes(l.status),
      };
    });
    return ok(res, { items, next_cursor: hasMore ? String(page[page.length - 1].id) : null });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
