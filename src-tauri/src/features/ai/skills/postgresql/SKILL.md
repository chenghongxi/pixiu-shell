# PostgreSQL 会话、锁、缓存和复制

postgresql_activity 只列当前可见活动，超过 5 秒是仍在执行的查询，不是历史慢查询；检查不可见会话。postgresql_database 为当前库的累计死锁和缓冲区读命中，分母为零时命中率未知。postgresql_replication 区分恢复模式和下游复制，未报告回放延迟不等于零。默认 socket 连接失败时不切换用户或猜测其他实例。
