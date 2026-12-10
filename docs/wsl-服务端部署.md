# WSL2 Ubuntu 服务端部署说明

本文记录如何在 Windows 的 WSL2 Ubuntu 环境里构建并运行 HanshanCampus+ 服务端（Express + SQLite），并与 Windows 宿主侧互通验证。适用于 Windows 10/11 + WSL2 环境。

## 前提

- Windows 侧已安装 WSL2 与 Ubuntu 发行版（实测版本：Ubuntu 24.04.3 LTS）。检查方式：

  ```
  wsl -l -v
  ```

  确认 `Ubuntu` 存在且 `VERSION` 为 2。
- WSL 内已安装 Node.js 22 LTS 或 24（实测：Node 24.22.3 + npm 11.19.1，经 NodeSource apt 源安装）。检查方式：

  ```
  wsl -d Ubuntu -- bash -lc "node -v && npm -v"
  ```

  若未安装，可用 NodeSource 源安装 Node 24：

  ```
  wsl -d Ubuntu -- bash -lc "curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/setup_24.x && sudo bash /tmp/setup_24.x && sudo apt-get install -y nodejs"
  ```

- 服务端代码位于仓库 `server/` 目录（`src/`、`package.json`、`package-lock.json`、`.env.example`）。

## 部署位置与首次安装

部署目标为 WSL 内 Linux 原生文件系统 `~/hanshan-server/`（不要在 `/mnt/d/...` 上直接运行，I/O 性能差且文件权限行为不同）。Windows 开发用的 `server/data/hanshan.db` 与 `node_modules` **不**复制过去；WSL 内用初始化脚本建全新库。

```
wsl -d Ubuntu -- bash -lc "mkdir -p ~/hanshan-server && cp -r /mnt/d/项目/HanshanCampus+/server/src ~/hanshan-server/ && cp /mnt/d/项目/HanshanCampus+/server/package.json /mnt/d/项目/HanshanCampus+/server/package-lock.json /mnt/d/项目/HanshanCampus+/server/.env.example ~/hanshan-server/"
```

安装依赖：

```
wsl -d Ubuntu -- bash -lc "cd ~/hanshan-server && npm ci"
```

注意：`better-sqlite3` 在较新的 Node 版本上可能没有预编译二进制，会回退源码编译，此时需要编译链：

```
wsl -d Ubuntu -- bash -lc "sudo apt-get install -y build-essential python3"
```

装完再重跑 `npm ci`。

## 环境变量（.env）

以 `.env.example` 为模板生成 `~/hanshan-server/.env`：

| 变量 | 取值 | 说明 |
| --- | --- | --- |
| PORT | 3100 | 与 Windows 开发态端口约定一致（ui 的 vite 代理、App 端 BASE_URL 都指向 3100） |
| JWT_SECRET | `openssl rand -hex 32` 生成 | 必填，缺失则进程启动即退出；建议 `chmod 600 .env` |
| JWT_EXPIRES_IN | 7d | 缺省即 7d |
| DB_PATH | 不设置 | 缺省 `server/data/hanshan.db`，相对启动目录（见下方启动脚本，已 `cd` 到部署目录） |
| AMAP_KEY | 可留空 | 拼车模块地理编码用，可选 |

生成示例（在 WSL 内执行）：

```
cd ~/hanshan-server
umask 177
{ echo "PORT=3100"; printf "JWT_SECRET=%s\n" "$(openssl rand -hex 32)"; echo "JWT_EXPIRES_IN=7d"; echo "AMAP_KEY="; } > .env
chmod 600 .env
```

`.env` 只保存在 WSL 内，不要提交进仓库。

## 建库（全新库）

```
wsl -d Ubuntu -- bash -lc "cd ~/hanshan-server && npm run db:init && npm run db:seed"
```

`db:init` 建全部 13 张表；`db:seed` 装入拼车/跑腿/交易地点等种子数据。数据库文件落在 `~/hanshan-server/data/hanshan.db`。

## 启动与停止

部署目录内提供两个脚本：

- `~/hanshan-server/start.sh` —— 后台启动服务，PID 记入 `server.pid`。关键点：使用 `setsid nohup node src/index.js ... < /dev/null &` 脱离启动会话。若只用普通 `nohup ... &`，启动它的 `wsl.exe` 会话一退出，进程会被 WSL 连树回收。
- `~/hanshan-server/stop.sh` —— 优先按 `server.pid` 停止，兜底按 3100 端口找进程停止。

```
wsl -d Ubuntu -- bash -lc "~/hanshan-server/start.sh"   # 启动
wsl -d Ubuntu -- bash -lc "~/hanshan-server/stop.sh"    # 停止
```

重复执行 `start.sh` 幂等：已在运行时直接回显现有 PID 退出。

## 验证

WSL 内验证：

```
wsl -d Ubuntu -- bash -lc "curl -s http://localhost:3100/api/zones"
```

Windows 宿主侧验证（WSL2 的 localhost 转发生效时，宿主 `localhost:3100` 直达 WSL 内服务）：

```
curl.exe http://localhost:3100/api/zones
```

两处都应返回 HTTP 200 与 zones JSON（`{"code":0,"message":"成功","data":[...]}`）。宿主侧 `netstat -ano` 里 3100 的 LISTENING 进程为 `wslrelay.exe`（WSL2 本地转发中继）属正常现象。

## 日志位置

- 运行日志：`~/hanshan-server/server.log`（`nohup` 重定向，启动/异常信息都在这里）。
- 数据库：`~/hanshan-server/data/hanshan.db`（WSL 内独立库，与 Windows 开发库互不影响）。

## 开机自持现状（重要事实）

当前为**手动启动**形态：WSL 发行版不会随 Windows 开机自动拉起本服务。Windows 重启、`wsl --shutdown`、或 WSL 内进程全部退出后，WSL 虚拟机会停止，需要重新执行一次 `start.sh`。只要服务进程在运行，WSL 虚拟机就会因存在活动进程而保持存活。如需真正的开机自持，可在 WSL 内启用 systemd 并配置用户服务（后续可选项）。

## 常见问题

1. **宿主 3100 被占**：Windows 开发态后端也约定 3100。若宿主已有 node 进程监听 3100（`netstat -ano | findstr :3100` 看 PID 非而 `wslrelay.exe`），`localhost:3100` 会命中宿主进程而非 WSL。此时要么停掉宿主实例，要么给 WSL 侧换端口（如 3110）并同步调整 `.env` 的 PORT 与消费方配置——换口需显式周知，不要静默换。
2. **`npm ci` 报 better-sqlite3 编译失败**：装 `build-essential python3` 后重试（见上文）。
3. **启动后马上就死 / 跨会话进程消失**：启动命令必须带 `setsid` 并重定向 stdin（`start.sh` 已处理）；手动起进程请直接用 `start.sh`。
4. **宿主 curl 不通（000/拒绝连接）但 WSL 内 200**：多为 WSL 虚拟机已停止（空闲无进程自动关停），进 WSL 执行一次 `start.sh` 即可；少数为 `.wslconfig` 里 `localhostForwarding` 被关，恢复默认开启即可。
5. **端口 000 且 WSL 内也不通**：查 `~/hanshan-server/server.log` 末尾，常见为 `.env` 缺 `JWT_SECRET`（进程启动即退出）。
6. **Git Bash 调 `wsl.exe` 传参注意**：含 `$变量` 或以 `/` 开头的参数可能被 MSYS 引号层改写，复杂命令建议用 `wsl -d Ubuntu -- bash -s <<'EOF' ... EOF` 从 stdin 直灌脚本执行。
