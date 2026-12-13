@echo off
rem ============================================================
rem HanshanCampus+ 服务端（WSL 开发机）登录自启样例
rem 原理：wsl.exe 进入默认发行版，把工作目录切到 ~/hanshan-server
rem       后执行 start.sh（脚本幂等：已在运行则直接退出，不会重复起服）。
rem 注意：
rem   1) 本文件只是样例，不会自行注册任何计划任务；
rem   2) 先在 WSL 里手动跑一次 ~/hanshan-server/start.sh，确认能正常起服
rem      （首次需要 .env 与依赖就绪），再用下方 schtasks 命令注册登录任务；
rem   3) -d 后的发行版名按 wsl -l -v 的输出修改；--cd 后的用户名按实际改。
rem ============================================================

wsl.exe -d Ubuntu --cd /home/<wsl用户名>/hanshan-server -- ./start.sh

rem ------------------------------------------------------------
rem 注册「用户登录时」计划任务（管理员或当前用户 cmd / PowerShell 中执行一次）：
rem
rem   schtasks /Create /TN "HanshanServer-WSL" /TR "<本文件完整路径，如 D:\tools\wsl-autostart.cmd>" /SC LOGON /F
rem
rem 说明：
rem   /TN  任务名，任意可读名称
rem   /TR  要运行的命令（指向本 .cmd 文件的完整路径）
rem   /SC LOGON   当前用户登录时触发
rem   /F          同名任务存在时覆盖
rem
rem 查看任务：schtasks /Query /TN "HanshanServer-WSL" /V
rem 手动运行：schtasks /Run /TN "HanshanServer-WSL"
rem 删除任务：schtasks /Delete /TN "HanshanServer-WSL" /F
rem
rem 验证：登录后执行 wsl.exe -d Ubuntu --cd /home/<wsl用户名>/hanshan-server -- ./stop.sh 前先 curl 本机端口确认服务在（见部署手册健康检查一节）。
rem ------------------------------------------------------------
