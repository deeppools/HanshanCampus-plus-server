#!/usr/bin/env bash
# HSC+ 服务端启动（WSL 自持）：setsid+nohup 脱离会话，PID 记入 server.pid
set -e
cd "$(dirname "$0")"
if [ -f server.pid ] && kill -0 "$(cat server.pid)" 2>/dev/null; then
  echo "已在运行: PID $(cat server.pid)"
  exit 0
fi
setsid nohup node src/index.js > server.log 2>&1 < /dev/null &
echo $! > server.pid
sleep 1
if kill -0 "$(cat server.pid)" 2>/dev/null; then
  echo "started: PID $(cat server.pid)"
else
  echo "启动失败，查看 server.log:"; tail -20 server.log; exit 1
fi
