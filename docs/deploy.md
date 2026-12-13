# HanshanCampus+ 服务端 · 上线部署手册

适用对象：把社区服务端（Express + SQLite）部署到一台公网 Linux 服务器并配好域名、HTTPS 与日常运维的维护者。

样例文件同目录参考：

| 文件 | 用途 |
| --- | --- |
| `../deploy/hanshan-server.service` | systemd 服务样例（专用用户、开机自启、崩溃自动拉起） |
| `../deploy/nginx-hanshan.conf` | Nginx 反向代理 + HTTPS 样例（含安全响应头与上传大小对齐） |
| `../deploy/wsl-autostart.cmd` | Windows 开发机（WSL）登录自启样例（仅文件，不自动注册任务） |

---

## 1. 系统要求

- 一台公网 Linux 服务器（Ubuntu 22.04 LTS 或更新的 Debian 系发行版均可），1 核 1GB 起步即可。
- 一个已解析到该服务器的域名。
- 软件依赖：Node.js LTS（≥22）、Nginx、Certbot（第 7 步安装）。

> 中国大陆服务器绑定域名需完成 ICP 备案后才能对外提供 80/443 服务（见第 15 步合规提醒）。

## 2. 安装 Node LTS

以 Ubuntu / NodeSource 为例：

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # 应输出 v22.x
```

## 3. 获取代码与安装依赖

```bash
sudo mkdir -p /opt/hanshan-server
sudo chown "$USER":"$USER" /opt/hanshan-server
git clone <仓库地址> /opt/hanshan-server
cd /opt/hanshan-server/server
npm ci --omit=dev
```

> 只装生产依赖。`better-sqlite3` 是原生模块，服务器上 `npm ci` 会现场编译，需要 `build-essential` 与 `python3`（`sudo apt-get install -y build-essential python3`）。若无编译条件，服务端会自动回退到 Node 22+ 内置的 `node:sqlite` 驱动，功能不受影响。

## 4. 准备 .env

在 `server/` 目录创建 `.env`（模板见仓库里的 `.env.example`，全部是占位值）。键名与说明：

| 键 | 是否必填 | 含义 | 建议值 |
| --- | --- | --- | --- |
| `PORT` | 否 | Node 监听端口（本机） | `3000`（Nginx 反代到它） |
| `JWT_SECRET` | **必填** | 登录令牌签名密钥 | `openssl rand -hex 32` 生成的强随机串；**缺失会拒绝启动（任何模式一致）** |
| `JWT_EXPIRES_IN` | 否 | 令牌有效期 | 默认 `7d`，如需调整属产品决定 |
| `DB_PATH` | 否 | SQLite 数据文件路径 | 默认 `<server>/data/hanshan.db`，一般不填 |
| `AMAP_KEY` | 拼车搜索要用 | 高德 Web 服务 Key | 见第 13 步 |
| `TRUST_PROXY` | 反代后必设 | 是否信任代理头（取真实客户端 IP） | 置于 Nginx 后设 `1`；直连形态不要设（默认不信任，限流防伪造头绕过） |
| `LOGIN_FAIL_WINDOW_MS` | 否 | 登录失败计数窗口 | 默认 `600000`（10 分钟） |
| `LOGIN_FAIL_MAX_PER_ACCOUNT` | 否 | 同学号窗口内密码错误上限 | 默认 `10` |
| `LOGIN_FAIL_MAX_PER_IP` | 否 | 同 IP 窗口内密码错误上限 | 默认 `300`（多人共用出口 IP 故意放宽，见第 11 步） |
| `REGISTER_WINDOW_MS` | 否 | 注册按 IP 计数窗口 | 默认 `3600000`（1 小时） |
| `REGISTER_MAX_PER_IP` | 否 | 同 IP 窗口内注册请求上限 | 默认 `100`（放宽原因同上） |
| `BACKUP_ENABLED` | 否 | 每日备份总开关 | 默认 `1`（开）；设 `0` 关闭 |
| `BACKUP_DIR` | 否 | 备份目录 | 默认 `<server>/backups` |
| `BACKUP_INTERVAL_MS` | 否 | 备份间隔 | 默认 `86400000`（24 小时） |
| `BACKUP_CHECK_INTERVAL_MS` | 否 | 备份检查周期 | 默认 `3600000`（1 小时） |
| `BACKUP_KEEP` | 否 | 备份保留份数 | 默认 `14`，超出自动删最旧 |

```bash
# 生成 JWT_SECRET（示例形态，请用你自己生成的值）
openssl rand -hex 32
# 写入 .env 后收紧权限
chmod 600 .env
```

## 5. 创建专用系统用户与目录权限

```bash
sudo useradd -r -s /usr/sbin/nologin hanshan
sudo chown -R hanshan:hanshan /opt/hanshan-server
sudo chmod 600 /opt/hanshan-server/server/.env
```

## 6. 首次启动（systemd）

```bash
# 建表（新库；已有库会幂等跳过）
cd /opt/hanshan-server/server && sudo -u hanshan npm run db:init

# 安装 systemd 服务
sudo cp deploy/hanshan-server.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hanshan-server
systemctl status hanshan-server
```

健康检查（本机直连 Node 端口）：

```bash
curl -s http://127.0.0.1:3000/api/zones
# 实测返回：HTTP 200，信封 {"code":0,"message":"成功","data":[…分区列表…]}
```

`code` 为 `0` 即服务正常。后续每次升级/重启后都重复这一条。

## 7. Nginx 反向代理 + HTTPS（Certbot）

```bash
sudo apt-get install -y nginx certbot python3-certbot-nginx
sudo mkdir -p /var/www/certbot

# 先放 HTTP 配置（去掉 443 段亦可，certbot 会自动改写；推荐直接放完整样例后由 certbot 接管证书路径）
sudo cp deploy/nginx-hanshan.conf /etc/nginx/conf.d/hanshan.conf
sudo nano /etc/nginx/conf.d/hanshan.conf   # 把 your.domain.example 替换为实际域名
sudo nginx -t && sudo systemctl reload nginx

# 签发证书（Certbot 惯例路径 /etc/letsencrypt/live/<域名>/）
sudo certbot --nginx -d your.domain.example
```

`certbot --nginx` 会自动把证书路径写进配置并加装 HTTP→HTTPS 跳转。签发完成后：

```bash
curl -s https://your.domain.example/api/zones   # 同样应返回 code 0
```

同时确认 `.env` 已设 `TRUST_PROXY=1`（第 4 步），让服务端从 `X-Forwarded-For` 取真实客户端 IP，登录/注册限流按真实 IP 计数。**只有流量确实经过可控反代时才开启**；直连形态保持默认（不信任），否则限流可被伪造头绕过。

## 8. 防火墙

只对公网开放 80 / 443（SSH 端口按自己习惯保留）：

```bash
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status
```

Node 的 3000 端口只监听本机回环访问（Nginx 反代），不要对公网开放。

## 9. 日志查看

```bash
journalctl -u hanshan-server -f          # 实时日志
journalctl -u hanshan-server --since today
```

服务端启动时会打印监听端口、备份循环状态；备份完成/失败、限流触发前的密码错误均有对应日志行（`[备份]` 前缀等）。

## 10. 日常运维

### 10.1 升级（发新版代码）

```bash
cd /opt/hanshan-server/server
# 1) 先手动做一次备份（见 10.3；自动备份仍在后台按天跑）
curl -s http://127.0.0.1:3000/api/zones >/dev/null   # 升级前确认服务正常
# 2) 拉新代码
cd /opt/hanshan-server && git pull
cd server && npm ci --omit=dev
# 3) 重启
sudo systemctl restart hanshan-server
# 4) 健康检查
curl -s http://127.0.0.1:3000/api/zones
```

### 10.2 从备份恢复数据库

```bash
sudo systemctl stop hanshan-server
cd /opt/hanshan-server/server/data
# 备份文件是独立的完整 .db；恢复 = 用备份替换数据文件
sudo rm -f hanshan.db-wal hanshan.db-shm        # 先清掉旧 WAL 伴生文件
sudo cp /opt/hanshan-server/server/backups/<某次备份>.db hanshan.db
sudo chown hanshan:hanshan hanshan.db
sudo systemctl start hanshan-server
curl -s http://127.0.0.1:3000/api/zones          # 健康检查确认
```

### 10.3 手动备份 / 下载备份

自动备份由服务进程内完成（每 24 小时一次，默认保留 14 份，备份完成后自动做完整性校验）。手动立即备份：重启一次服务即可（启动即检查，距上次成功备份满 24 小时就会先备一份）；或临时把 `BACKUP_CHECK_INTERVAL_MS` 调小再重启。

下载到本地（在本地机器执行）：

```bash
scp user@your.domain.example:/opt/hanshan-server/server/backups/hanshan-backup-*.db ./backups/
```

### 10.4 上传图片的备份（不在数据库里）

上传图片存于 `server/uploads/`（本地磁盘），数据库备份不含它们。定期打包或同步一次即可（示例）：

```bash
# 打包当天上传（服务器上 cron 任选频率）
tar -czf /tmp/uploads-$(date +%F).tar.gz -C /opt/hanshan-server/server uploads
# 或增量同步到另一块盘 / 对象存储（示例 rsync 到本机备份盘）
rsync -a --delete /opt/hanshan-server/server/uploads/ /mnt/backup/hanshan-uploads/
```

### 10.5 证书续期

Certbot 装好后自带 systemd 定时器，通常无需人工干预。验证：

```bash
sudo certbot renew --dry-run
systemctl list-timers | grep certbot
```

## 11. 登录 / 注册限流说明

- 登录（`POST /api/auth/login`）：同一学号 10 分钟内密码错误满 10 次后，窗口内其余登录请求一律拒绝（业务码 **2003**，提示「登录尝试次数过多，请 10 分钟后再试」）；同一 IP 10 分钟内密码错误满 300 次同样拒绝。登录成功会清零该学号计数。
- 注册（`POST /api/auth/register`）：同一 IP 每小时超过 100 次注册请求即拒绝（业务码 **2004**，提示「注册过于频繁，请稍后再试」）。所有到达的注册请求都计数（含参数不合法被拒的），否则恶意请求可零成本绕过限流。
- 按 IP 的阈值为什么放得比较宽：校园网与手机流量下，大量用户共用同一个出口 IP（NAT），上线首日集中注册、集中输错口令是常态，按 IP 收紧会误伤正常用户。防撞库的主力是**按学号**的 10 次/10 分钟，按 IP 只是兜底拦滥用，故默认放宽（登录 300 次/10 分钟、注册 100 次/小时）。若上线后观察到单 IP 滥用迹象，在 `.env` 里调低 `LOGIN_FAIL_MAX_PER_IP` / `REGISTER_MAX_PER_IP` 即可（键名见第 4 步配置表），改完重启生效。
- 客户端无需任何配合改动：登录/注册表单会把带业务码错误的消息原文显示出来，2003/2004 的提示语已按用户可读标准撰写。
- 阈值与窗口全部可用 `.env` 调整（键名见第 4 步配置表）。

## 12. 高德 Key（拼车搜索）

- 环境变量：`AMAP_KEY`（第 4 步配置表）。未配置时拼车的地点搜索会返回业务码 1001（参数/服务不可用提示），其余功能不受影响。
- 申请：高德开放平台（https://lbs.amap.com/）注册开发者 → 控制台创建应用 → 添加 Key，服务平台选「**Web 服务**」。
- 为什么放在服务端而不是 App 里：Key 打进 App 包会随安装包分发，无法控制使用方；放服务端则 Key 永不出服务器，可随时更换，且能配 **IP 白名单**（在高德控制台把 Key 限定为服务器出口 IP），泄露风险大幅降低。
- 建议：申请后在高德控制台为该 Key 绑定服务器 IP 白名单，并设置每日配额告警。

## 13. 服务端换地址（换域名或端口）

服务端地址定了或变了以后，无需发 App 新版本，直接更新线上版本清单里的服务地址字段：

```bash
# 在仓库根目录（需要已登录 gh CLI）
node ui/scripts/set-community-origin.cjs https://your.domain.example
# 可选参数：
#   --tag vX.Y.Z   指定要改的版本（缺省取线上最新版本）
#   --dry-run      只打印改前改后，不上传
```

说明：已装客户端在下次检查更新时自动改用新地址；清单资产有分钟级缓存，生效需稍等。App 当前默认连的是开发地址，**上线前务必执行本步切换**。

## 14. 合规提醒

- 中国大陆服务器绑定域名提供 Web 服务，须完成 **ICP 备案**（服务器供应商控制台均有备案入口，备案期间域名不能解析到大陆服务器对外服务）。
- 线上**必须全程 HTTPS**（本手册第 7 步已配置，HTTP 全部 301 到 HTTPS）。
- App 端当前默认连开发地址，上线前按第 13 步切换到正式域名。

## 15. 开发机（Windows + WSL）登录自启

开发机上的 WSL 实例要随 Windows 登录自动拉起时，用样例 `../deploy/wsl-autostart.cmd`：

1. 先在 WSL 里手动跑通一次 `~/hanshan-server/start.sh`（`.env` 与依赖就绪）。
2. 把样例 `.cmd` 复制到一个固定位置（如 `D:\tools\wsl-autostart.cmd`），按注释改发行版名与 WSL 用户名。
3. 注册登录时计划任务（执行一次即可，样例文件不会自行注册）：

```bat
schtasks /Create /TN "HanshanServer-WSL" /TR "D:\tools\wsl-autostart.cmd" /SC LOGON /F
```

4. 验证 / 管理：`schtasks /Query /TN "HanshanServer-WSL" /V`、手动运行 `schtasks /Run …`、删除 `schtasks /Delete /TN "HanshanServer-WSL" /F`。

> 生产服务器用第 6 步的 systemd（`Restart=always`）即可，这一节只为 Windows 开发机。
