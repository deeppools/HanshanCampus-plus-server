# HanshanCampus+ 服务端

韩山Campus+ 的服务端，基于 Express 与 better-sqlite3（SQLite），提供认证、帖子、评论、拼车、跑腿、交易、评价、分区、推荐、上传等接口。

## 目录结构

```
src/
  index.js          入口
  config.js         配置（读取 .env）
  middleware/       鉴权（auth）、统一响应（resp）
  routes/           业务路由：auth、posts、comments、likes、topics、carpool、errand、trade、reviews、zones、recommend、uploads
  db/               schema.sql、建库（init.js）、迁移（migrate.js）、种子数据（seed.js）、连接（index.js）
  utils/            points、sanitize
docs/               部署文档
start.sh            启动脚本
stop.sh             停止脚本
```

## 从零启动

1. 复制 `.env.example` 为 `.env`，填写 `JWT_SECRET`（缺失时进程启动即退出，可用 `openssl rand -hex 32` 生成）
2. `npm ci`
3. `npm run db:init`（按 schema.sql 建表）
4. `npm run db:seed`（灌入地点字典）
5. `./start.sh` 启动，`./stop.sh` 停止

开发与部署环境为 Node 24。WSL 环境下的部署细节见 `docs/wsl-服务端部署.md`。

## 不在仓库里的内容

- `.env`：含密钥，请按 `.env.example` 自行生成
- `data/`：SQLite 数据库，运行时自动生成
- `uploads/`：用户上传的图片，运行时生成
- `node_modules/`：依赖，用 `npm ci` 安装
