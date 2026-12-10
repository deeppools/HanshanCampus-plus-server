-- HanshanCampus+ 论坛模块建表脚本
-- 用户表：phone 仅存储不验证
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  student_no    TEXT NOT NULL UNIQUE,
  nickname      TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  phone         TEXT,
  avatar        TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 分区表
CREATE TABLE IF NOT EXISTS zones (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  key  TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);

-- 帖子表：author_id 后台永久保留（即使匿名也不删），出口处脱敏
CREATE TABLE IF NOT EXISTS posts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  zone_id       INTEGER NOT NULL REFERENCES zones(id),
  author_id     INTEGER NOT NULL REFERENCES users(id),
  is_anonymous  INTEGER NOT NULL DEFAULT 0, -- 0 实名 / 1 匿名
  title         TEXT NOT NULL,
  content       TEXT NOT NULL,
  like_count    INTEGER NOT NULL DEFAULT 0,
  comment_count INTEGER NOT NULL DEFAULT 0,
  view_count    INTEGER NOT NULL DEFAULT 0, -- 浏览量：详情被打开即 +1（服务端原子自增，不防刷）
  images        TEXT,                       -- 帖子配图：JSON 数组 ≤3 张（元素=/uploads/<随机文件>，选填）
  created_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  is_deleted    INTEGER NOT NULL DEFAULT 0  -- 软删标记
);
CREATE INDEX IF NOT EXISTS idx_posts_zone_id_desc ON posts(zone_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_created_at   ON posts(created_at);
CREATE INDEX IF NOT EXISTS idx_posts_hot          ON posts(like_count, comment_count);

-- 评论表：两级结构（parent_id 为空是顶层评论，否则是对顶层评论/楼中楼的回复）
CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id    INTEGER NOT NULL REFERENCES posts(id),
  author_id  INTEGER NOT NULL REFERENCES users(id),
  parent_id  INTEGER REFERENCES comments(id),
  content    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS idx_comments_post_id ON comments(post_id, id);

-- 点赞表：唯一约束保证幂等
CREATE TABLE IF NOT EXISTS likes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  post_id    INTEGER NOT NULL REFERENCES posts(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  UNIQUE(user_id, post_id)
);

-- ========== 拼车模块 ==========
-- 拼车地点表：type 分为校园/市区/交通枢纽三类
CREATE TABLE IF NOT EXISTS carpool_locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK(type IN ('campus','city','transport')),
  name TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0);

-- 拼车行程表：status 状态机 recruiting→full→departed / recruiting|full→cancelled
CREATE TABLE IF NOT EXISTS carpool_trips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  driver_id INTEGER NOT NULL REFERENCES users(id),
  from_location_id INTEGER NOT NULL REFERENCES carpool_locations(id),
  to_location_id   INTEGER NOT NULL REFERENCES carpool_locations(id),
  from_note TEXT, to_note TEXT,
  depart_at TEXT NOT NULL,
  seats_total INTEGER NOT NULL CHECK(seats_total BETWEEN 1 AND 6),
  seats_taken INTEGER NOT NULL DEFAULT 0,
  cost_mode TEXT NOT NULL CHECK(cost_mode IN ('aa','host')),
  note TEXT, status TEXT NOT NULL DEFAULT 'recruiting'
    CHECK(status IN ('recruiting','full','departed','cancelled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));
CREATE INDEX IF NOT EXISTS idx_trips_depart ON carpool_trips(depart_at, status);
CREATE INDEX IF NOT EXISTS idx_trips_driver ON carpool_trips(driver_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_trips_route  ON carpool_trips(from_location_id, to_location_id, status);

-- 拼车报名表：trip_id+user_id 唯一（quit 后再报走 UPDATE 恢复）
CREATE TABLE IF NOT EXISTS carpool_participants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id INTEGER NOT NULL REFERENCES carpool_trips(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected','quit')),
  note TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(trip_id, user_id));
CREATE INDEX IF NOT EXISTS idx_participants_trip ON carpool_participants(trip_id, status);
CREATE INDEX IF NOT EXISTS idx_participants_user ON carpool_participants(user_id, id DESC);

-- ========== 跑腿模块 ==========
-- 跑腿预设地点表：type 分 快递点/校门/宿舍区/教学与生活区 四组（合规：不接地图 SDK，全预设）
CREATE TABLE IF NOT EXISTS errand_locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK(type IN ('express','gate','dorm','teaching')),
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  UNIQUE(type, name));

-- 跑腿订单表：一对一服务模型（一个需求仅一个接单者，acceptor_id 即关系载体）
-- status 状态机：pending 待接单 → accepted 已接单 → serving 进行中 → completed 已完成；
--                pending/accepted/serving 均可 cancelled 已取消；accepted 可被接单人放弃回退 pending
CREATE TABLE IF NOT EXISTS errand_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  publisher_id INTEGER NOT NULL REFERENCES users(id),
  acceptor_id INTEGER REFERENCES users(id),            -- 接单者；NULL = 待接单/被放弃回退
  type TEXT NOT NULL CHECK(type IN ('express','buy','todo')),  -- 取快递/代买/代办
  from_location_id INTEGER NOT NULL REFERENCES errand_locations(id),
  to_location_id   INTEGER NOT NULL REFERENCES errand_locations(id),
  deadline TEXT,                                       -- 截止时间 'YYYY-MM-DD HH:MM'，可空（选填）
  reward_note TEXT,                                    -- 酬劳说明：纯文本，线下自付，平台不碰钱
  pickup_info TEXT,                                    -- 取件信息（取件码/快递单号/手机尾号），接单成功后双方互见
  note TEXT,                                           -- 备注
  accept_note TEXT,                                    -- 接单留言（选填）
  proof_image TEXT,                                    -- S2 完成凭证（单张 /uploads/<随机文件>，确认完成时上传，可空）
  cancel_reason TEXT,                                  -- 取消原因（accepted 及以后阶段取消必填）
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','accepted','serving','completed','cancelled')),
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  accepted_at  TEXT,
  completed_at TEXT,
  cancelled_at TEXT);
CREATE INDEX IF NOT EXISTS idx_errand_orders_status_id   ON errand_orders(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_errand_orders_type_status ON errand_orders(type, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_errand_orders_publisher   ON errand_orders(publisher_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_errand_orders_acceptor    ON errand_orders(acceptor_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_errand_orders_deadline    ON errand_orders(deadline);

-- ========== 交易模块 ==========
-- 交易面交点表：type 分 校门/教学区/宿舍区/生活区 四组（合规：不接地图 SDK，全预设）
CREATE TABLE IF NOT EXISTS trade_locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK(type IN ('gate','teaching','dorm','life')),
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  UNIQUE(type, name));

-- 交易发布主表：一个 mode 区分 挂售(sell) / 求购(want)
-- 字段互斥在表级 CHECK 强制（与 API 校验、前端置灰构成三层防线）
-- status 状态机：active 在售/求购中 → dealing 交易中 → completed 已成交；
--                active / dealing 均可 cancelled 已下架；dealing 可被意向人放弃回退 active
CREATE TABLE IF NOT EXISTS trade_listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  publisher_id INTEGER NOT NULL REFERENCES users(id),
  mode TEXT NOT NULL CHECK(mode IN ('sell','want')),
  title TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('book','digital','daily','sports','other')),
  price INTEGER,                                    -- sell 必填；want 必须 NULL（整数元，仅展示）
  budget_min INTEGER,                               -- want 必填；sell 必须 NULL
  budget_max INTEGER,                               -- want 必填且 >= budget_min
  condition TEXT CHECK(condition IN ('new','like_new','light_used','used')),  -- sell 必填；want 必须 NULL
  description TEXT,                                 -- ≤500 字，自由文本，必须过违规词
  images TEXT,                                      -- S2 商品图（JSON 数组字符串，≤3 张，元素=/uploads/<随机文件>，可空）
  meetup_location_id INTEGER NOT NULL REFERENCES trade_locations(id),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK(status IN ('active','dealing','completed','cancelled')),
  cancel_reason TEXT,                               -- 下架/取消交易原因（dealing 阶段必填）
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  dealing_at   TEXT,                                -- 接受意向时刻；回退 active 时置 NULL
  completed_at TEXT,
  cancelled_at TEXT,
  -- 字段互斥约束（关键）：SQLite 的 CHECK 在表达式结果为 NULL 时视为「通过」，
  -- 因此每个数值列都必须显式 IS NOT NULL，否则 price IS NULL 时约束形同虚设
  CHECK (
       (mode = 'sell'
         AND price IS NOT NULL AND price BETWEEN 1 AND 99999
         AND condition IS NOT NULL
         AND budget_min IS NULL AND budget_max IS NULL)
    OR (mode = 'want'
         AND price IS NULL AND condition IS NULL
         AND budget_min IS NOT NULL AND budget_max IS NOT NULL
         AND budget_min BETWEEN 1 AND 99999 AND budget_max BETWEEN 1 AND 99999
         AND budget_max >= budget_min)
  ));

-- 交易意向表：一条发布可收到多个意向，但同一时刻只允许一个 accepted
-- intent 状态机：pending 待回应 → accepted 已接受 / rejected 未通过 / withdrawn 已撤回（含"放弃交易"）
CREATE TABLE IF NOT EXISTS trade_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES trade_listings(id),
  user_id    INTEGER NOT NULL REFERENCES users(id),
  message    TEXT,                                  -- 意向留言（议价/成色说明），≤100 字，过违规词
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','accepted','rejected','withdrawn')),
  close_reason TEXT,                                -- 撤回/放弃原因（accepted→withdrawn 必填）
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  accepted_at TEXT,
  resolved_at TEXT,                                 -- rejected / withdrawn 的时刻
  UNIQUE(listing_id, user_id));                     -- 一人一条：rejected/withdrawn 后重新提交走 UPDATE 复用本行

CREATE INDEX IF NOT EXISTS idx_trade_listings_mode_status ON trade_listings(mode, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_trade_listings_cat_status  ON trade_listings(category, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_trade_listings_publisher   ON trade_listings(publisher_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_trade_listings_meetup      ON trade_listings(meetup_location_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_trade_intents_listing      ON trade_intents(listing_id, status);
CREATE INDEX IF NOT EXISTS idx_trade_intents_user         ON trade_intents(user_id, id DESC);
-- 局部唯一索引：DB 层兜底"同一 listing 只能有一个 accepted 意向"（并发第 4 道防线）
CREATE UNIQUE INDEX IF NOT EXISTS uniq_trade_intents_accepted
  ON trade_intents(listing_id) WHERE status = 'accepted';

-- ========== 双向评价与积分（S3） ==========
-- 双向评价表：kind 区分 跑腿(errand) / 交易(trade)，ref_id 指向对应单据 id；
-- 双方各评对方一次：UNIQUE(kind, ref_id, from_user) 防重复；from/to 由服务端按单据关系计算，绝不信客户端
CREATE TABLE IF NOT EXISTS reviews (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK(kind IN ('errand','trade')),
  ref_id     INTEGER NOT NULL,
  from_user  INTEGER NOT NULL REFERENCES users(id),
  to_user    INTEGER NOT NULL REFERENCES users(id),
  rating     INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
  comment    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(kind, ref_id, from_user),
  CHECK(from_user <> to_user)
);
CREATE INDEX IF NOT EXISTS idx_reviews_to_user ON reviews(to_user, id DESC);
CREATE INDEX IF NOT EXISTS idx_reviews_ref     ON reviews(kind, ref_id);

-- 积分流水表：只增不改的账本（余额 = SUM(delta)）；发放端点在完成事务内写入，
-- UNIQUE(user_id, reason, ref) 防同一单据对同一人重复发放
CREATE TABLE IF NOT EXISTS points_ledger (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  delta      INTEGER NOT NULL,                       -- 正=发放（本期仅 +5），负=扣减（预留）
  reason     TEXT NOT NULL CHECK(reason IN ('errand_complete','trade_complete')),
  ref        INTEGER NOT NULL,                       -- errand_orders.id / trade_listings.id
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(user_id, reason, ref)
);
CREATE INDEX IF NOT EXISTS idx_points_user ON points_ledger(user_id, id DESC);
