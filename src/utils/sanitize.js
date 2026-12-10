// 出口脱敏工具：匿名帖绝不输出 author_id，昵称固定「匿名同学」
'use strict';

const ANON_NICKNAME = '匿名同学';

// 帖子脱敏：is_anonymous=1 → author:{nickname:'匿名同学',avatar:null}
// images：帖子配图出口（JSON 解析+形态过滤，默认 []，与交易商品图同规格——绝不让脏数据透出）
function sanitizePost(row) {
  if (!row) return null;
  const post = {
    id: row.id,
    zone_id: row.zone_id,
    is_anonymous: row.is_anonymous,
    title: row.title,
    content: row.content,
    images: imagesOut(row.images),
    like_count: row.like_count,
    comment_count: row.comment_count,
    view_count: row.view_count ?? 0,
    created_at: row.created_at,
  };
  if (row.is_anonymous === 1) {
    post.author = { nickname: ANON_NICKNAME, avatar: null };
  } else {
    post.author = { nickname: row.author_nickname ?? null, avatar: row.author_avatar ?? null };
  }
  return post;
}

// 评论脱敏：评论 v1 全实名，直接带昵称/头像；楼中楼附 parent 摘要（无父评论时 parent:null）
function sanitizeComment(row) {
  if (!row) return null;
  const comment = {
    id: row.id,
    post_id: row.post_id,
    parent_id: row.parent_id ?? null,
    content: row.content,
    created_at: row.created_at,
    author: { nickname: row.author_nickname ?? null, avatar: row.author_avatar ?? null },
  };
  if (row.parent_id != null) {
    comment.parent = {
      id: row.parent_id,
      content_summary: summarize((row.parent_content ?? ''), 30),
      author_nickname: row.parent_author_nickname ?? null,
    };
  } else {
    comment.parent = null;
  }
  return comment;
}

// 文本摘要：超长截断并加省略号
function summarize(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(0, max) + '…';
}

// S2 图片字段出库（trade_listings.images JSON 数组 / errand_orders.proof_image 单张）：
// 只放行 /uploads/ 本服务链接形态，解析失败/形态不符一律归空——绝不让脏数据透出到前端
const UPLOAD_URL_RE = /^\/uploads\/[0-9a-f]{24}\.(jpg|png|webp)$/;
function imagesOut(v) {
  if (!v) return [];
  try {
    const arr = JSON.parse(v);
    return Array.isArray(arr) ? arr.filter((u) => typeof u === 'string' && UPLOAD_URL_RE.test(u)) : [];
  } catch (e) {
    return [];
  }
}
function proofImageOut(v) {
  return typeof v === 'string' && UPLOAD_URL_RE.test(v) ? v : null;
}

// ========== 拼车模块 ==========
// 行程脱敏：地点只出 id+name；driver 只出昵称/头像；绝不出 driver_id 等内部敏感字段
function sanitizeTrip(row, { is_owner = false } = {}) {
  if (!row) return null;
  return {
    id: row.id,
    from_location: { id: row.from_location_id, name: row.from_location_name ?? null },
    to_location: { id: row.to_location_id, name: row.to_location_name ?? null },
    from_note: row.from_note ?? null,
    to_note: row.to_note ?? null,
    depart_at: row.depart_at,
    seats_total: row.seats_total,
    seats_taken: row.seats_taken,
    cost_mode: row.cost_mode,
    note: row.note ?? null,
    status: row.status,
    created_at: row.created_at,
    driver: { nickname: row.driver_nickname ?? null, avatar: row.driver_avatar ?? null },
    is_owner: !!is_owner,
  };
}

// 参与者脱敏：
// - 手机号互见规则：仅「accepted 状态的车主与乘客」互见 phone；pending 对任何人只可见昵称/头像
// - phone 空输出 null；未登录（canSeePhone=false）participants 全脱敏（无 phone）
// - 不输出任何敏感内部信息（含 user_id/driver_id 等内部标识）
function sanitizeParticipant(row, { canSeePhone = false } = {}) {
  if (!row) return null;
  const out = {
    id: row.id,
    status: row.status,
    note: row.note ?? null,
    created_at: row.created_at,
    user: { nickname: row.user_nickname ?? null, avatar: row.user_avatar ?? null },
  };
  // 仅 accepted 参与者存在被互见手机号的资格，且查看方须为车主或已上车的 accepted 成员
  if (canSeePhone && row.status === 'accepted') {
    out.user.phone = row.user_phone ?? null;
  }
  return out;
}

// ========== 跑腿模块 ==========
// 跑腿订单脱敏：
// - 绝不出 publisher_id / acceptor_id / 任何内部 id（仅输出业务字段与昵称头像）
// - 手机号互见：acceptor_id 非空（关系已建立）且查看方为双方之一时，publisher.phone 与 acceptor.phone 才输出；否则字段缺省
// - 取件信息 pickup_info：发起人恒可见（自己的数据）；接单人仅 acceptor_id 非空后可见；其他人缺省
// - is_owner / is_acceptor 由服务端用 req.user.uid 与 publisher_id/acceptor_id 比对计算，绝不信客户端
function sanitizeErrandOrder(row, { is_owner = false, is_acceptor = false } = {}) {
  if (!row) return null;
  const related = !!row.acceptor_id && (is_owner || is_acceptor);   // 关系已建立且查看方为双方
  const out = {
    id: row.id,
    type: row.type,
    from_location: { id: row.from_location_id, name: row.from_location_name ?? null },
    to_location: { id: row.to_location_id, name: row.to_location_name ?? null },
    deadline: row.deadline ?? null,
    reward_note: row.reward_note ?? null,
    note: row.note ?? null,
    status: row.status,
    created_at: row.created_at,
    accept_note: row.accept_note ?? null,
    cancel_reason: row.cancel_reason ?? null,
    accepted_at: row.accepted_at ?? null,
    completed_at: row.completed_at ?? null,
    cancelled_at: row.cancelled_at ?? null,
    proof_image: proofImageOut(row.proof_image),
    publisher: { nickname: row.publisher_nickname ?? null, avatar: row.publisher_avatar ?? null },
    acceptor: row.acceptor_id
      ? { nickname: row.acceptor_nickname ?? null, avatar: row.acceptor_avatar ?? null }
      : null,
    is_owner: !!is_owner,
    is_acceptor: !!is_acceptor
  };
  if (related) {
    out.publisher.phone = row.publisher_phone ?? null;
    if (out.acceptor) out.acceptor.phone = row.acceptor_phone ?? null;
  }
  if (is_owner || is_acceptor) out.pickup_info = row.pickup_info ?? null; // 接单人此时 acceptor_id 必非空
  return out;
}

// ========== 交易模块 ==========
// 交易列表项脱敏（广场 / 我的 / role=intent 内嵌 listing 共用）：
// - 只输出业务字段，永不输出 phone / intents / accepted_intent / cancel_reason / publisher_id
// - is_owner 由服务端用 JWT uid 与 publisher_id 比对计算，绝不信客户端
function sanitizeTradeListItem(row, { is_owner = false } = {}) {
  if (!row) return null;
  return {
    id: row.id,
    mode: row.mode,
    title: row.title,
    category: row.category,
    price: row.price ?? null,
    budget_min: row.budget_min ?? null,
    budget_max: row.budget_max ?? null,
    condition: row.condition ?? null,
    description: row.description ?? null,
    images: imagesOut(row.images),
    meetup_location: { id: row.meetup_location_id, name: row.meetup_name ?? null },
    status: row.status,
    created_at: row.created_at,
    publisher: { nickname: row.publisher_nickname ?? null, avatar: row.publisher_avatar ?? null },
    is_owner: !!is_owner,
  };
}

// 交易意向脱敏：
// - 默认不带 user；仅发布者查看意向列表时 withUser=true（昵称/头像）
// - phone 仅「accepted 且查看方与之意向人互见」时输出（showPhone 由调用方按 listing 状态判定）
// - 绝不出 user_id / listing_id 等内部标识
function sanitizeTradeIntent(row, { withUser = false, showPhone = false, withCloseReason = true } = {}) {
  if (!row) return null;
  const out = {
    id: row.id,
    status: row.status,
    message: row.message ?? null,
    created_at: row.created_at,
    accepted_at: row.accepted_at ?? null,
    resolved_at: row.resolved_at ?? null,
  };
  if (withCloseReason) out.close_reason = row.close_reason ?? null;
  if (withUser) {
    out.user = { nickname: row.user_nickname ?? null, avatar: row.user_avatar ?? null };
    if (showPhone) out.user.phone = row.user_phone ?? null;
  }
  return out;
}

// 交易发布详情脱敏：
// - 绝不出 publisher_id / user_id / 意向人 id 等内部标识
// - 手机号互见：listing 处于 dealing/completed 且 accepted 意向存在，且查看方为发布者或 accepted 意向人时，
//   publisher.phone 与 accepted_intent.user.phone 才输出；其余情况字段缺省
// - accepted_intent 仅在双方可见时输出（他人只知道 status=dealing，不知道对手是谁）
// - intents 列表仅发布者可见（调用方传入已脱敏数组）
// - is_owner / is_offerer 由服务端计算，绝不信客户端
function sanitizeTradeListing(row, { is_owner = false, is_offerer = false, my_intent = null, intents = null } = {}) {
  if (!row) return null;
  const related =
    !!row.accepted_intent_id && ['dealing', 'completed'].includes(row.status) && (is_owner || is_offerer);
  const out = {
    id: row.id,
    mode: row.mode,
    title: row.title,
    category: row.category,
    price: row.price ?? null,
    budget_min: row.budget_min ?? null,
    budget_max: row.budget_max ?? null,
    condition: row.condition ?? null,
    description: row.description ?? null,
    images: imagesOut(row.images),
    meetup_location: { id: row.meetup_location_id, name: row.meetup_name ?? null },
    status: row.status,
    cancel_reason: row.cancel_reason ?? null,
    created_at: row.created_at,
    dealing_at: row.dealing_at ?? null,
    completed_at: row.completed_at ?? null,
    cancelled_at: row.cancelled_at ?? null,
    publisher: { nickname: row.publisher_nickname ?? null, avatar: row.publisher_avatar ?? null },
    is_owner: !!is_owner,
    is_offerer: !!is_offerer,
    my_intent: my_intent ? sanitizeTradeIntent(my_intent) : null,
  };
  // 交易对手方：仅双方可见。非双方连 accepted_intent 键都不输出（§6.4 审计口径：
  // 键出现即视为暴露对手方身份），因此不能写成 accepted_intent:null
  if (related) {
    out.accepted_intent = {
      user: { nickname: row.accepted_nickname ?? null, avatar: row.accepted_avatar ?? null },
      accepted_at: row.accepted_intent_at ?? null,
    };
    out.publisher.phone = row.publisher_phone ?? null;
    out.accepted_intent.user.phone = row.accepted_phone ?? null;
  }
  if (is_owner && Array.isArray(intents)) out.intents = intents;
  return out;
}

module.exports = {
  ANON_NICKNAME,
  sanitizePost,
  sanitizeComment,
  sanitizeTrip,
  sanitizeParticipant,
  sanitizeErrandOrder,
  sanitizeTradeListItem,
  sanitizeTradeIntent,
  sanitizeTradeListing,
};
