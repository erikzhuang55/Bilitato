# Bilitato 大盘归档与影子验证

## 数据口径

日期统一使用 Asia/Shanghai。每日快照截至前天，给凌晨 02:30 的旧汇总任务留出一个完整周期。候选文件写入私有 `v1/shadow/<日期>/<sha256>.json`。30 天快照沿用 `v1/shadow/latest.json`，7 天和 90 天分别使用 `v1/shadow/7d/latest.json` 和 `v1/shadow/90d/latest.json`。对照旧默认 30 天缓存时排除缓存生成当天及以后日期；最近七个完整日如果未被旧缓存覆盖，仅用旧口径的日活表按日期查询补齐对照。所有参与对照的日期必须一致，最近七个完整日必须全部对照成功。此对照不覆盖完整的 90 天。候选文件和旧大盘数据库缓存均保留。当前站点继续使用旧数据源。

- `usage_events` 保留事件、任务和重试关联所需的列，删除视频标题、视频标识及通用 metadata，仅投影 task_id、strategy 和 outcome_category。
- `usage_activity_daily` 保留用户日活以及 direct/raw 计数。新功能统计以同一用户、版本、日期、功能、事件和状态为粒度，使用 direct 加上已归档 raw 与 rollup raw 的较大值，避免重复计数。旧口径对照单独使用原 event_count。
- `usage_stats_daily` 保留独立上报的聚合用量、耗时和 Token。原始任务事件的 Token 与这个来源可能不同。视频标识仅用于源表分页，并不写入 Parquet。
- `usage_daily_unique_users` 为长期去重补充历史观测。身份使用现有 user_hash 的稳定摘要，按最早观测日永久去重。累计值受源表历史和回填覆盖限制。首次安装与首次观测分开，未满 D1/D7/D30 的 cohort 返回 null。
- 任务质量按用户、功能、task_id 取最近终态，分开记录有终态的已发起任务、完整成功和失败。自动恢复按策略和任务计数，分别展示策略直接成功及最终成功或部分完成。重试点击保留为单独事件计数。

JSON 无身份、会话、任务或视频记录。Parquet 与去重注册表留在私有桶，仅供服务器读取。站点接入时由有鉴权的服务器读取最终 JSON，浏览器无需持有 Storage 密钥。

## 资源控制与清理顺序

- 单并发，不排队补跑当天失败的生产抓取。私有桶的日期登记挡住当天重复执行。每次最多 14 个日期、420 次数据库查询，用已有日期索引做 200 行键集分页。查询限时 5 秒，HTTP 单次限时 20 秒，GitHub Actions 作业限时 18 分钟。
- 已运行当日常规归档后，维护者可以手动开启一次 `extra_backfill`，单并发补最多 14 个近期缺口，额外预算为 64 MiB、600 次查询。它逐日验证并登记文件，去重与快照由下一轮常规作业处理。
- 常规作业完成日期登记后，`recover_snapshots` 可使用尚未占用的同一个当日额外批次补齐 90 天窗口的缺日，并重新计算和对照快照。它与 `extra_backfill` 共用日期登记及预算。
- GitHub 仓库变量 `BILITATO_ARCHIVE_BACKFILL_RANGE` 可指定最多 30 个历史日期，格式为 `YYYY-MM-DD:YYYY-MM-DD`。定时作业完成常规批次后，如有指定日期尚未归档，会用当天的额外批次从最早缺日开始补齐。日期全部登记后恢复为每天仅跑常规批次。
- 常规作业每天最多 48 MiB 的源数据及 Storage 对象传输预算，含上传和回下载验证。单页超过 256 KiB 或单表单日超过 20,000 行时失败。单对象上限 5 MiB，已登记归档、去重状态及快照合计按 192 MiB 停止增长。项目其他业务的流量、Storage 计费、协议开销和失败遗留的未登记对象需要在 Usage 面板一起观察。
- 先处理接近 7 天和 90 天清理线的日期，再补齐标准快照需要的近 31 天、90 天窗口的更早日期，最后回填其他历史。7 天快照也读取 31 天，以便显示真实 MAU 和 D30 留存。90 天快照只有在四张源表的分区连续齐全、没有原始任务或日活明细可能已经被清理的日期、并且当日剩余预算足够时才发布。它的等待不影响 30 天快照。启动和曝光的原始历史缺失风险随快照写入。
- 旧任务也会删除 90 天之前的日活明细。原始事件只保留生产当时仍可查的行。2026-12-13 查到原始事件与日活明细最早从 2026-09-14（上海时间）开始，两张统计表最早从 2026-03-22 开始。
- 每个源表日期在同一个只读事务里做独立行数核验和分页导出，再检查 Parquet 行数及内容，以及上传后下载的字节校验和。完整的一天才更新私有 manifest。缺日、预算耗尽、哈希不一致、生产旧缓存对照失败时沿用上一次通过的快照。
- 切换或调整清理前，先检查 manifest 中下一个清理线的所有分区和哈希，趁对应原始行仍在线，对当天候选再做前置逐分区同时间点核对。首批启动/曝光原始历史已过旧清理线，已有 rollup 会参与指标，但不能回补缺失的事件级细节。有缺口时继续保留现有读取路径。清理改动必须单独提交和验收。

## 部署前置

1. 审核并应用仓库里的独立迁移。它预建私有桶和 NOLOGIN 归档角色。使用 Supabase SQL 管理权限为该角色设置密码并开启 LOGIN。给 Actions 使用指向本项目的 Supabase session pooler DSN，用户名为 `bilitato_dashboard_archive.qdksdauixnbgrgkilgac`。直连则使用 `bilitato_dashboard_archive`。
2. 在 GitHub 的 `dashboard-archive` 环境配置 `BILITATO_ARCHIVE_DSN`、`BILITATO_DB_CA_PEM`（项目提供的数据库 CA）和 `BILITATO_STORAGE_KEY`（仅服务器使用的 Storage 服务端密钥）。测试作业使用合成数据。仅可信 main 分支的生产作业读取环境密钥。
3. 审核完合并到 main，设置仓库变量 `BILITATO_DASHBOARD_ARCHIVE_ENABLED=true`。首次手动运行并查看 workflow 结果、私有 manifest 和 shadow JSON。根据预算分天完成回填。关闭该变量可暂停归档。
4. 比较完整日期的 DAU、任务发起量和旧任务终态成功率，再核对站点当前使用的版本、任务分类、模型及重试报表。新质量指标按任务去重，旧趋势按日活表事件计数，两者之间的差异需要按各自分母对照。站点在生产验收通过后才切换。
5. 启动和曝光逐条事件继续在线保留 7 天。其他原始事件及日活明细在站点切换并完成对应分区的归档复核后，先考虑由 90 天缩到 60 天。待 90 天快照上线、验证 60 天以外的历史任务能从归档查回，再考虑缩到 30 天。两张独立统计表保留现有策略。任何线上删除和空间回收都应独立验证。

## 站点切换准备（2026-12-19）

已确认 Bilitato Product Analytics 站点有源代码编辑权限，并已取得现有源代码。服务端已有 `SUPABASE_URL` 与 `SUPABASE_SERVICE_ROLE_KEY` 配置。站点当前 `app/analytics.ts` 通过 `get_usage_dashboard_v2` 读取旧大盘，并接受版本、功能、模型筛选。页面使用 `DashboardData` 结构；新快照是独立的数据结构。

| 页面数据 | 新快照接入条件 |
| --- | --- |
| DAU、WAU、MAU、可观测用户和日趋势 | 直接读取 `overview` 与 `legacy_activity_trend`；日期标签使用 `through_date`，避免把前天数据标注为今日。 |
| 增长留存 | 使用 `growth_daily` 与 `growth_retention`，将未成熟的 cohort 显示为空。 |
| 功能、模型和任务质量 | 使用 `features`、`task_quality`、`task_lifecycle` 与 `errors`。任务去重后的成功率和耗时分位数应使用新的定义。 |
| 旧版漏斗、版本统计和多维筛选 | 必须先明确对应的快照维度并补齐精确聚合；跨版本、模型合并的去重人数与耗时 P95 不能直接相加或取平均。 |
| 重试 | 使用 `retries` 与 `retry_events`。旧界面上的整体首次失败和修复率需要验证任务去重及分母后再映射。 |

在站点服务端通过已有密钥读取私有 Storage 的 `v1/shadow/.../latest.json`，校验 `schema_version`、窗口、截止日期和 `legacy_comparison.status` 后再渲染。站点访问权限沿用已有设置。先在可回退的预览中核对上述功能和筛选，再切换生产入口。旧缓存及在线保留策略直到完成验收均保留。

## 此分支验证

2026-12-13 生产只读检查确认旧缓存刷新在上海时间 12:00、清理在 02:30，均启用。2026-12-05 到 2026-12-11 七个完整日的 DAU、任务发起量、任务终态成功率与旧缓存逐日匹配。事件分页的 PostgreSQL 执行计划使用 `usage_events_created_at_idx`。生产桶和 Actions 归档环境尚未就绪，生产文件、真实日流量及站点接入需要在部署后验收。

本地验证可在安装 `scripts/dashboard_archive/requirements.txt` 和 pytest 后执行

```bash
PYTHONPATH=scripts/dashboard_archive python -m pytest tests/dashboard_archive -q
```
