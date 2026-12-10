#!/usr/bin/env bash
# HSC+ 服务端停止：优先按 server.pid，兜底按 3100 端口
cd "$(dirname "$0")"
if [ -f server.pid ]; then
  PID=$(cat server.pid)
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID" && echo "stopped: PID $PID"
  else
    echo "PID $PID 未在运行"
  fi
  rm -f server.pid
  exit 0
fi
PIDS=$(ss -ltnp 2>/dev/null | grep ':3100 ' | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u)
if [ -n "$PIDS" ]; then
  for p in $PIDS; do kill "$p" && echo "stopped (by port): PID $p"; done
else
  echo "未发现运行中的服务（无 server.pid，3100 无监听）"
fi
