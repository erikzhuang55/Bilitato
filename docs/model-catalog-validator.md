# ModelScope 模型目录自动验证

任务每日扫描魔搭国内 API-Inference 的完整公开目录。已有 ModelScope 预设优先验证，其余文本候选按最近检查时间轮转。探测使用不带提供方后缀的模型 ID，跳过明显的图像生成、音频、嵌入、量化和专用模型。

每次验证依次发出普通文本、JSON 内容和流式输出三个小请求。临时网络错误、超时、HTTP 5xx 和突发限流只重试失败项，每项最多尝试三次。响应给出 Retry-After 时按该值等待。等待超过 30 秒或耗尽当轮 12 次额外请求的预算时，延后复测并跳过该模型当天的计数。账号鉴权、额度不足和多厂商整体异常跳过该轮计数。按北京时间每天最多计一次，同日成功可以覆盖先前失败。

新增候选连续两个有效检测日通过后，汇总 Issue 会提示核对官方赠送额度，再按字幕摘要、分段、结构化输出或速度评估入库价值。预设连续三个有效检测日失败后提示移除。已确认下架的 ID 从预设和探测范围移除，仍可从完整目录发现同系列的新 ID。非预设候选连续三个有效检测日失败后暂停探测。

单个模型返回 401 时，使用另一款近期可用模型发送普通文本请求确认鉴权，优先选择不同厂商。复测也返回 401 时停止后续请求。403 型号立即退出监测，历史状态只保留排除标记。已确认的模型失败按北京时间每天累计一次，独立鉴权异常和限流跳过计数。

详细报告保存在 GitHub Actions 摘要和 Artifact。统一异常 Issue 保存目录基线与检测历史。维护者确认后更新本地和 Supabase 预设。

## 首次启用

1. 在 GitHub 仓库的 Actions secrets 中配置 `MODELSCOPE_API_KEY`。只复制访问令牌本身，不要复制页面说明、字段名或其他文字。
2. 在 Actions 中手动运行一次 `Model catalog validator`，确认报告正常；之后任务每天自动运行一次。

API Key 只能保存在 GitHub Secrets 中，不能写入扩展、仓库或浏览器端代码。检测器会在发起请求前拒绝包含中文、空格等非令牌内容的配置，避免生成整批模型异常的误报。历史状态保存在自动维护的 GitHub Issue 中，不需要数据库密钥。

## 本地检查

仅抓取公开目录，不发送模型测试请求：

```powershell
npm run models:validate:dry-run
```

配置 `MODELSCOPE_API_KEY` 后使用 `--dry-run`，可以实际验证，但不会更新 GitHub Issue：

```powershell
npm run models:validate:dry-run
```

正式运行：

```powershell
npm run models:validate
```

每次运行会生成 `model-catalog-report.json`；GitHub Actions 同时会把摘要写入任务页面并保留报告 14 天。

## 可调参数

- `MODEL_VALIDATOR_CONCURRENCY`：并发数，默认 2。
- `MODEL_VALIDATOR_TIMEOUT_MS`：单次请求超时，默认 45000 毫秒。
- `MODEL_VALIDATOR_MAX_VALIDATIONS`：单次最多实际调用并验证的模型数，默认 20，优先检查预设。
- `MODELSCOPE_BASE_URL`：仅用于测试或切换兼容端点。
