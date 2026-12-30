# Prometheus 指标、告警与抓取

按指标名、精确标签和聚合使用 prometheus_query，range 为整数分钟；资源用量或排行用 prometheus_metrics，range 带 m/h 单位。趋势按用户原始时长传 range，最多展示 5 条，不用即时值或相邻时间窗代替。function 和 window 配对计算窗口统计，计数器可用 rate 或 increase。告警查 alerts，区分 pending、firing；抓取状态查 targets。空结果不代表正常。集群用 ssh_k8s_services 发现已授权的代理入口，目标不明确先澄清。
