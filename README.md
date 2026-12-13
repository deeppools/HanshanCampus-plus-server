# HanshanCampus+ 服务端

校园社区服务端：Express + SQLite（better-sqlite3 / node:sqlite 自动回退），统一响应信封（HTTP 恒 200，业务码区分），JWT 鉴权，图片上传，进程内登录/注册限流与每日在线备份。

## 目录结构

```
server/
├─ src/
│  ├─ index.js            # 入口：中间件、路由挂载、trust proxy、备份循环
│  ├─ config.js           # 配置（环境变量；生产缺 JWT_SECRET 拒绝启动）
│  ├─ backup.js           # 每日在线备份（完整性校验 + 保留份数）
│  ├─ db/                 # 连接封装 / schema / 迁移 / 种子
│  ├─ middleware/         # auth（JWT）、rate-limit（登录/注册限流）、resp（统一信封）
│  ├─ routes/             # auth / zones / posts / comments / likes / topics /
│  │                      # carpool / errand / trade / uploads / reviews / recommend
│  └─ utils/
├─ test/                  # Node 自带 test runner；全部用临时库 + 随机端口
├─ deploy/                # 部署样例：systemd / Nginx+HTTPS / WSL 自启
├─ docs/deploy.md         # 上线部署手册（配置表、步骤清单、日常运维）
└─ .env.example           # 配置模板（占位值）
```

## 快速开始

```bash
cd server
cp .env.example .env       # 填 JWT_SECRET（openssl rand -hex 32）
npm ci
npm run db:init            # 建表（幂等）
npm start                  # 默认 3000；先建库再启动
```

健康检查：`curl http://127.0.0.1:3000/api/zones` → HTTP 200 且信封 `code` 为 0。

## 脚本

| 命令 | 说明 |
| --- | --- |
| `npm start` | 启动服务（读 `.env` / 环境变量） |
| `npm run dev` | 开发模式（--watch 自动重启） |
| `npm run db:init` | 建表（schema.sql，幂等） |
| `npm run db:seed` | 种子数据 |
| `npm test` | 一次跑全部服务端测试 |
| `npm run test:auth` | 注册/登录字段校验回归 |
| `npm run test:rate-limit` | 登录/注册限流 |
| `npm run test:backup` | 每日备份模块 |

> 测试纪律：所有测试用临时目录里的临时库（`DB_PATH`/`JWT_SECRET`/`PORT` 环境变量注入，随机端口），不触碰 `data/hanshan.db`；不要以默认配置在 `server/` 目录起服调试数据——那会读写开发库。

## 配置

全部环境变量（含限流与备份的默认值、是否必填、建议值）见 `docs/deploy.md` 第 4 步配置表；模板见 `.env.example`（仅占位值）。

关键行为：

- **缺 `JWT_SECRET` 直接拒绝启动**（任何模式一致，无 fallback；按提示在 `.env` 里配置一个随机长字符串，如 `openssl rand -hex 32` 生成）。
- **trust proxy 默认不信任**：`req.ip` 取套接字地址，不读 `X-Forwarded-For`（限流不可被伪造头绕过）。置于 Nginx 后按手册设 `TRUST_PROXY=1`。
- **每日备份默认开启**：24 小时一次，目录 `backups/`，保留 14 份，自动完整性校验；`BACKUP_ENABLED=0` 关闭。上传图片不在数据库内，备份方法见手册 10.4。

## 部署

上线（公网服务器 + 域名 + HTTPS）照手册一步步做：[`docs/deploy.md`](docs/deploy.md)。样例文件在 `deploy/`（systemd 服务、Nginx 反代、WSL 登录自启）。

## 业务码速查

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1001 | 参数错误 |
| 2001 | 学号已存在 |
| 2002 | 账号或密码错误 |
| 2003 | 登录尝试次数过多（限流） |
| 2004 | 注册过于频繁（限流） |
| 3001 / 3002 | 未登录或 token 无效 / token 已过期 |
| 4001 | 无权操作 |
| 5000 | 服务器错误 |
| 5601 | 备注含违规表述 |
