# Nginx 连接、502/504 与上游排查

按需查 nginx_status 连接和累计请求，nginx_access 核对默认日志最近 1000 行的解析覆盖和错误码，nginx_upstream 核对上游超时、拒绝和提前关闭。样本不是固定时长，不能据此对应单次请求或认定根因。nginx_config 只统计主配置中的指令，不展开 include，不代表语法通过或已生效。状态页失败不代表服务停止。
