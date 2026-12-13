# Bilitato 大盘归档与影子验证

## 数据口径

日期统一使用 Asia/Shanghai。每日快照截至前天，给凌晨 02:30 的旧汇总任务留出一个完整周期。新快照先写入私有 `v1/shadow/<日期>/<sha256>.json`。旧口径的已结束日期对照通过后才更新 `v1/shadow/latest.json`。候选文件和旧大盘数据库缓存均保留。当前站点继续使用旧数据源。

- `usage_events` 保留事件、任务和重试关联所需的列，删除视频标题、视频标识及通用 metadata，仅投影 task_id、strategy 和 outcome_category。
- `usage_activity_daily` 保留用户日活以及 direct/raw 计数。新功能统计以同一用户、版本、日期、功能、事件和状态为粒度，使用 direct 加上已归档 raw 与 rollup raw 的较大值，避免重复计数。旧口径对照单独使用原 event_count。
- `usage_stats_daily` 保留独立上报的聚合用量、耗时和 Token。原始任务事件的 Token 与这个来源可能不同。视频标识仅用于源表分页，并不写入 Parquet。
- `usage_daily_unique_users` 为长期去重补充历史观测。身份使用现有 user_hash 的稳定摘要，按最早观测日永久去重。累计值受源表历史和回填覆盖限制。首次安装与首次观测分开，未满 D1/D7/D30 的 cohort 返回 null。
- 任务质量按用户、功能、task_id 取最近终态，分开记录有终态的已发起任务、完整成功和失败。自动恢复按策略和任务计数，分别展示策略直接成功及最终成功或部分完成。重试点击保留为单独事件计数。

JSON 无身份、会话、任务或视频记录。Parquet 与去重注册表留在私有桶，仅供服务器读取。站点接入时由有鉴权的服务器读取最终 JSON，浏览器无需持有 Storage 密钥。

## 资源控制与清理顺序

- 单并发，不排队补跑当天失败的生产抓取。私有桶的日期登记挡住当天重复执行。每次最多 14 个日期、420 次数据库查询，用已有日期索引做 200 行键集分页。查询限时 5 秒，HTTP 单次限时 20 秒，GitHub Actions 作业限时 18 分钟。
- 应用层每天最多 48 MiB 的源数据及 Storage 对象传输预算，含上传和回下载验证。单页超过 256 KiB 或单表单日超过 20,000 行时失败。单对象上限 5 MiB，已登记归档、去重状态及快照合计按 192 MiB 停止增长。项目其他业务的流量、Storage 计费、协议开销和失败遗留的未登记对象需要在 Usage 面板一起观察。
- 先处理接近 7 天和 90 天清理线的日期，再补近期窗口与历史。旧任务也会删除 90 天之前的日活明细。原始事件只保留生产当时仍可查的行，历史风险标志随快照提供。2026-12-13 查到原始事件与日活明细最早从 2026-09-14（上海时间）开始，两张统计表最早从 2026-03-22 开始。
- 每个源表日期在同一个只读事务里做独立行数核验和分页导出，再检查 Parquet 行数及内容，以及上传后下载的字节校验和。完整的一天才更新私有 manifest。缺日、预算耗尽、哈希不一致、生产旧缓存对照失败时沿用上一次通过的快照。
- 切换或调整清理前，先检查 manifest 中下一个清理线的所有分区和哈希，趁对应原始行仍在线，对当天候选再做前置逐分区同时间点核对。首批启动/曝光原始历史已过旧清理线，已有 rollup 会参与指标，但不能回补缺失的事件级细节。有缺口时继续保留现有读取路径。清理改动必须单独提交和验收。

## 部署前置

1. 审核并应用仓库里的独立迁移。它预建私有桶和 NOLOGIN 归档角色。使用 Supabase SQL 管理权限为该角色设置密码并开启 LOGIN。给 Actions 使用指向本项目的 Supabase session pooler DSN，用户名为 `bilitato_dashboard_archive.qdksdauixnbgrgkilgac`。直连则使用 `bilitato_dashboard_archive`。
2. 在 GitHub 的 `dashboard-archive` 环境配置 `BILITATO_ARCHIVE_DSN`、`BILITATO_DB_CA_PEM`（项目提供的数据库 CA）和 `BILITATO_STORAGE_KEY`（仅服务器使用的 Storage 服务端密钥）。测试作业使用合成数据。仅可信 main 分支的生产作业读取环境密钥。
3. 审核完合并到 main，设置仓库变量 `BILITATO_DASHBOARD_ARCHIVE_ENABLED=true`。首次手动运行并查看 workflow 结果、私有 manifest 和 shadow JSON。根据预算分天完成回填。关闭该变量可暂停归档。
4. 比较完整日期的 DAU、任务发起量和旧任务终态成功率，再核对站点当前使用的版本、任务分类、模型及重试报表。新质量指标按任务去重，旧趋势按日活表事件计数，两者之间的差异需要按各自分母对照。站点在生产验收通过后才切换。

## 此分支验证

2026-12-13 生产只读检查确认旧缓存刷新在上海时间 12:00、清理在 02:30，均启用。2026-12-05 到 2026-12-11 七个完整日的 DAU、任务发起量、任务终态成功率与旧缓存逐日匹配。事件分页的 PostgreSQL 执行计划使用 `usage_events_created_at_idx`。生产桶和 Actions 归档环境尚未就绪，生产文件、真实日流量及站点接入需要在部署后验收。

本地验证可在安装 `scripts/dashboard_archive/requirements.txt` 和 pytest 后执行

```bash
PYTHONPATH=scripts/dashboard_archive python -m pytest tests/dashboard_archive -q
```
