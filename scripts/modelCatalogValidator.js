import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { PROVIDERS } from '../utils/providerAdapter.js';

const PROVIDER = 'modelscope';
const DEFAULT_BASE_URL = 'https://api-inference.modelscope.cn/v1';
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_MAX_VALIDATIONS = 20;
const BEIJING_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });
const MAX_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 30_000;
const EXCLUDED_MODEL_IDS = new Set([
  'Qwen/Qwen3.5-122B-A10B',
  'Qwen/Qwen3.5-27B',
  'Qwen/Qwen3.5-35B-A3B',
  'Qwen/Qwen3.5-397B-A17B',
  'deepseek-ai/DeepSeek-V4-Pro-0813',
  'ZhipuAI/GLM-4.7-Flash',
  'deepseek-ai/DeepSeek-V4-Flash-0731',
  'deepseek-ai/DeepSeek-V4-Pro',
  'deepseek-ai/DeepSeek-V4.1-Flash',
  'meituan-longcat/LongCat-Flash-Lite',
  'MiniMax/MiniMax-M3',
]);

function envNumber(name, fallback, minimum = 1) {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value >= minimum ? value : fallback;
}

export function validateModelScopeApiKey(value) {
  const apiKey = String(value || '').trim();
  if (!apiKey) throw new Error('缺少 MODELSCOPE_API_KEY');
  if (!/^[\x21-\x7E]+$/.test(apiKey)) {
    throw new Error('MODELSCOPE_API_KEY 格式不正确：请只复制 ModelScope 访问令牌本身，不要包含中文说明、空格或换行');
  }
  return apiKey;
}

export function normalizeCatalog(payload) {
  if (!payload || !Array.isArray(payload.data)) {
    throw new Error('ModelScope 模型目录返回格式不正确：缺少 data 数组');
  }

  return [...new Set(payload.data
    .map((item) => (typeof item?.id === 'string' ? item.id.trim() : ''))
    .filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
}

export function isTargetTextModel(modelId) {
  const id = String(modelId || '').trim();
  const name = id.split('/').at(-1);
  return /^[^/:]+\/[^/:]+$/.test(id)
    && !EXCLUDED_MODEL_IDS.has(id)
    && !/Image|(?:^|[-_.])(?:VL|ASR|TTS|Embedding|Rerank|Video|Audio|PT|Base|GGUF|FP8|INT8|INT4|AWQ|GPTQ|NVFP4)(?:[-_.]|$)/i.test(name)
    && !/^(?:InternVL|XiYanSQL)|(?:AntAngelMed|CompassJudger|[-_]Intent)(?:[-_]|$)/i.test(name);
}

export function diffCatalog(discoveredModels, knownModels) {
  const discovered = new Set(discoveredModels);
  const known = new Set(knownModels);
  return {
    added: [...discovered].filter((id) => !known.has(id)).sort(),
    missing: [...known].filter((id) => !discovered.has(id)).sort(),
    unchanged: [...discovered].filter((id) => known.has(id)).sort(),
  };
}

export function parseJsonContent(content) {
  if (typeof content !== 'string') throw new Error('响应内容不是字符串');
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    if (start < 0) throw new Error('响应中没有 JSON 对象');
    for (let end = start + 1; end < trimmed.length; end += 1) {
      if (trimmed[end] !== '}') continue;
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        // Keep scanning until the first complete JSON object is found.
      }
    }
    throw new Error('响应中没有完整的 JSON 对象');
  }
}

export function classifyProbeResults(results) {
  if (results.every((result) => result.status === 'ok')) return 'available';
  const priority = ['auth_error', 'quota_exhausted', 'forbidden', 'rate_limited', 'unavailable', 'degraded', 'incompatible'];
  return priority.find((status) => results.some((result) => result.status === status)) || 'incompatible';
}

export function prioritizeValidationTargets(models, candidateById) {
  return [...models].sort((left, right) => {
    const leftCheckedAt = Date.parse(candidateById.get(left)?.last_checked_at || '');
    const rightCheckedAt = Date.parse(candidateById.get(right)?.last_checked_at || '');
    const leftTime = Number.isFinite(leftCheckedAt) ? leftCheckedAt : 0;
    const rightTime = Number.isFinite(rightCheckedAt) ? rightCheckedAt : 0;
    return leftTime - rightTime || left.localeCompare(right);
  });
}

function sanitizeError(value) {
  return String(value || '')
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]')
    .slice(0, 500);
}

function classifyHttpFailure(status, body) {
  if (status === 403) return 'forbidden';
  if ([400, 402, 429].includes(status)
    && /insufficient[_ -]?(?:quota|balance)|(?:quota|balance|magicubes?).{0,30}(?:exhausted|exceeded|insufficient|used up)|余额不足|额度不足|额度已用完|魔粒不足/i.test(body)) return 'quota_exhausted';
  if (status === 401) return 'auth_error';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'degraded';
  if (status === 404 || /no provider supported|model.{0,30}(not found|does not exist|不存在)/i.test(body)) return 'unavailable';
  return 'incompatible';
}

function retryDelayMs(header, attempt) {
  if (header) {
    const seconds = Number(header);
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
    if (Number.isFinite(delay)) return Math.max(0, delay);
  }
  return 2000 * (2 ** (attempt - 1));
}

async function retryProbe(options) {
  let attempt = 1;
  for (;;) {
    const { retryable, retryAfter, ...result } = await runProbe(options);
    if (!retryable || attempt === MAX_ATTEMPTS) return { ...result, attempts: attempt };
    const delay = retryDelayMs(retryAfter, attempt);
    if (delay > MAX_RETRY_WAIT_MS || !options.takeRetry()) {
      return { ...result, attempts: attempt, retryDeferred: true };
    }
    await wait(delay);
    attempt += 1;
  }
}

async function runProbe({ baseUrl, apiKey, model, kind, timeoutMs }) {
  const isStream = kind === 'stream';
  const prompt = kind === 'json'
    ? 'Return only this JSON object with no markdown: {"ok":true,"items":[{"id":1}]}'
    : 'Reply with exactly OK.';
  const body = {
    model,
    messages: [{ role: 'user', content: prompt }],
    // Reasoning models may spend the first tokens in reasoning_content before
    // emitting message.content. A tiny limit would incorrectly reject them.
    max_tokens: kind === 'json' ? 256 : 128,
    temperature: 0,
    stream: isStream,
  };
  const startedAt = Date.now();

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      const status = classifyHttpFailure(response.status, text);
      return {
        kind,
        status,
        retryable: status === 'rate_limited' || status === 'degraded',
        retryAfter: response.headers.get('Retry-After'),
        latencyMs,
        errorCode: `http_${response.status}`,
        errorMessage: sanitizeError(text || response.statusText),
      };
    }

    if (isStream) {
      let content = '';
      let reasoningContent = '';
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          const event = JSON.parse(data);
          content += event?.choices?.[0]?.delta?.content || '';
          reasoningContent += event?.choices?.[0]?.delta?.reasoning_content || '';
        } catch {
          return { kind, status: 'incompatible', latencyMs, errorCode: 'invalid_sse', errorMessage: '流式响应包含无法解析的数据' };
        }
      }
      if (!content.trim()) {
        if (reasoningContent.trim()) {
          return { kind, status: 'degraded', latencyMs, errorCode: 'reasoning_only', errorMessage: '模型只返回了推理过程，没有最终文本' };
        }
        return { kind, status: 'incompatible', latencyMs, errorCode: 'empty_stream', errorMessage: '流式响应没有文本内容' };
      }
      return { kind, status: 'ok', latencyMs };
    }

    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return { kind, status: 'incompatible', latencyMs, errorCode: 'invalid_json_response', errorMessage: '接口返回的不是有效 JSON' };
    }
    const message = payload?.choices?.[0]?.message;
    const content = message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      if (typeof message?.reasoning_content === 'string' && message.reasoning_content.trim()) {
        return { kind, status: 'degraded', latencyMs, errorCode: 'reasoning_only', errorMessage: '模型只返回了推理过程，没有最终文本' };
      }
      return { kind, status: 'incompatible', latencyMs, errorCode: 'empty_choices', errorMessage: '响应 choices 为空或没有文本内容' };
    }
    if (kind === 'json') {
      try {
        const parsed = parseJsonContent(content);
        if (parsed?.ok !== true || !Array.isArray(parsed?.items) || parsed.items[0]?.id !== 1) {
          throw new Error('JSON 结构不符合预期');
        }
      } catch (error) {
        return { kind, status: 'incompatible', latencyMs, errorCode: 'invalid_model_json', errorMessage: sanitizeError(error.message) };
      }
    }
    return { kind, status: 'ok', latencyMs };
  } catch (error) {
    const timedOut = ['TimeoutError', 'AbortError'].includes(error?.name);
    return {
      kind,
      status: 'degraded',
      latencyMs: Date.now() - startedAt,
      retryable: true,
      errorCode: timedOut ? 'timeout' : 'network_error',
      errorMessage: sanitizeError(error?.message),
    };
  }
}

async function validateModel(options) {
  const results = [];
  for (const kind of ['text', 'json', 'stream']) {
    const result = await retryProbe({ ...options, kind });
    results.push(result);
    if (result.status !== 'ok') break;
  }
  const status = classifyProbeResults(results);
  return {
    status,
    probes: results,
    latencyMs: Math.max(...results.map((result) => result.latencyMs || 0)),
    errorCode: results.find((result) => result.status !== 'ok')?.errorCode || null,
    errorMessage: results.find((result) => result.status !== 'ok')?.errorMessage || null,
  };
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

export function updateModelDays(previous, day, outcome) {
  const days = previous ?? {};
  if (outcome === 'skip' || days.lastDay > day) return days;
  const sameDay = days.lastDay === day;
  if (sameDay && (days.lastOutcome === 'success' || outcome === 'failure')) return days;
  const beforeDay = sameDay ? days.beforeDay : days.lastOutcome || null;
  const beforeCount = sameDay ? days.beforeCount : days.count || 0;
  return {
    lastDay: day,
    lastOutcome: outcome,
    count: beforeDay === outcome ? beforeCount + 1 : 1,
    beforeDay,
    beforeCount,
  };
}

function hasSystemicFailure(validations) {
  const organizations = new Set(validations.map(({ model }) => model.split('/')[0]));
  return organizations.size >= 2 && validations.every(({ probes }) => {
    const last = probes.at(-1);
    return ['timeout', 'network_error', 'http_429'].includes(last?.errorCode) || /^http_5\d\d$/.test(last?.errorCode);
  });
}

async function readStateFile(path) {
  if (!path) return { candidates: [] };
  try {
    const state = JSON.parse(await readFile(path, 'utf8'));
    return {
      candidates: Array.isArray(state?.candidates) ? state.candidates : [],
      catalog: Array.isArray(state?.catalog) ? state.catalog : null,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { candidates: [] };
    throw new Error(`读取历史检测状态失败：${sanitizeError(error?.message)}`);
  }
}

async function writeSummary(report) {
  await writeFile('model-catalog-report.json', `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const lines = [
    '# ModelScope 模型目录验证',
    '',
    `- 目录模型：${report.counts.discovered}`,
    `- 新发现：${report.counts.added}`,
    `- 目录消失（未删除）：${report.counts.missing}`,
    `- 本次验证：${report.counts.validated}`,
    `- 当前检测异常：${report.counts.unavailable}`,
    '',
  ];
  if (report.runBlocker) lines.push(`本次跳过模型检测天数累计（${report.runBlocker}）。`, '');
  if (report.readyForReview.length) lines.push('## 连续通过，待核对免费条件和入库价值', '', ...report.readyForReview.map(id => '- ' + id), '');
  if (report.suggestedRemovals.length) lines.push('## 连续失败，建议移出预设', '', ...report.suggestedRemovals.map(id => '- ' + id), '');
  if (report.added.length) lines.push('## 新模型 / 新版本', '', ...report.added.map((id) => `- ${id}`), '');
  if (report.unavailable.length) lines.push('## 本次不可用或不兼容', '', ...report.unavailable.map((item) => `- ${item.model}: ${item.status}${item.errorCode ? ` (${item.errorCode})` : ''}`), '');
  if (report.statusChanges.length) lines.push('## 状态变化', '', ...report.statusChanges.map((item) => `- ${item.model}: ${item.from} → ${item.to}`), '');
  if (report.missing.length) lines.push('## 目录中消失（保留现有配置）', '', ...report.missing.map((id) => `- ${id}`), '');
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`, 'utf8');
}

export async function runValidator({ dryRun = false } = {}) {
  const baseUrl = (process.env.MODELSCOPE_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, '');
  const timeoutMs = envNumber('MODEL_VALIDATOR_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1_000);
  const concurrency = envNumber('MODEL_VALIDATOR_CONCURRENCY', DEFAULT_CONCURRENCY);
  const maxValidations = envNumber('MODEL_VALIDATOR_MAX_VALIDATIONS', DEFAULT_MAX_VALIDATIONS);
  const rawApiKey = process.env.MODELSCOPE_API_KEY || '';
  const apiKey = rawApiKey ? validateModelScopeApiKey(rawApiKey) : '';
  const statePath = process.env.MODEL_VALIDATOR_STATE_PATH || '';

  if (!dryRun && !apiKey) throw new Error('缺少 MODELSCOPE_API_KEY');

  const catalogResponse = await fetch(`${baseUrl}/models`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!catalogResponse.ok) throw new Error(`读取 ModelScope 模型目录失败：HTTP ${catalogResponse.status}`);
  const catalog = normalizeCatalog(await catalogResponse.json());
  if (!catalog.length) throw new Error('ModelScope 推理目录为空，本次跳过模型状态变更');

  const state = await readStateFile(statePath);
  const ignored = new Set(state.candidates.filter(row => row.last_error_code === 'http_403').map(row => row.model_id));
  const discovered = catalog.filter(id => isTargetTextModel(id) && !ignored.has(id));
  const trackedCandidates = state.candidates.filter(row => isTargetTextModel(row.model_id) && !ignored.has(row.model_id));
  const candidateById = new Map(trackedCandidates.map((row) => [row.model_id, row]));
  const catalogDiff = diffCatalog(catalog, state.catalog ?? []);
  const presets = new Set(PROVIDERS.modelscope.models.filter(id => isTargetTextModel(id) && !ignored.has(id)));
  const eligible = discovered.filter((id) => {
    const days = candidateById.get(id)?.days;
    return !presets.has(id) && (days?.lastOutcome !== 'failure' || days.count < 3);
  });
  const targets = apiKey ? [
    ...prioritizeValidationTargets(presets, candidateById),
    ...prioritizeValidationTargets(eligible, candidateById),
  ].slice(0, maxValidations) : [];
  const now = new Date().toISOString();
  const day = BEIJING_DAY.format(new Date(now));

  let retriesRemaining = 12;
  function takeRetry() {
    if (retriesRemaining === 0) return false;
    retriesRemaining -= 1;
    return true;
  }

  let accountBlocker = null;
  const successfulModels = new Set();
  const previousAvailable = trackedCandidates.filter(row => row.status === 'available').map(row => row.model_id);
  async function validateTarget(model) {
    if (accountBlocker || ignored.has(model)) return null;
    const result = await validateModel({ baseUrl, apiKey, model, timeoutMs, takeRetry });
    if (result.status === 'forbidden') {
      ignored.add(model);
      return null;
    }
    if (result.status === 'available') successfulModels.add(model);
    if (result.status === 'quota_exhausted') accountBlocker = 'quota_exhausted';
    if (result.status === 'auth_error' && !accountBlocker) {
      const references = [...new Set([...successfulModels, ...previousAvailable, ...presets])]
        .filter(id => id !== model && !ignored.has(id));
      const reference = references.find(id => id.split('/')[0] !== model.split('/')[0]) || references[0];
      if (reference) {
        const check = await retryProbe({ baseUrl, apiKey, model: reference, kind: 'text', timeoutMs, takeRetry });
        if (check.status === 'forbidden') ignored.add(reference);
        result.authCheck = { model: reference, status: check.status, errorCode: check.errorCode || null };
        if (check.status === 'auth_error' || check.status === 'quota_exhausted') accountBlocker = check.status;
      }
    }
    return { model, ...result };
  }

  const results = [];
  if (targets.length) {
    const first = await validateTarget(targets[0]);
    if (first) results.push(first);
    if (!accountBlocker) {
      const remaining = await mapWithConcurrency(targets.slice(1), concurrency, validateTarget);
      results.push(...remaining.filter(Boolean));
    }
  }

  const validations = results.filter(item => !ignored.has(item.model));
  const systemicFailure = hasSystemicFailure(validations);
  const runBlocker = accountBlocker || (systemicFailure ? 'provider_outage' : null);
  const rows = [];
  for (const validation of validations) {
    const previous = candidateById.get(validation.model);
    const deferred = validation.probes.some((probe) => probe.retryDeferred);
    const skipCount = deferred || ['rate_limited', 'auth_error', 'quota_exhausted'].includes(validation.status)
      || (runBlocker && validation.status === 'degraded');
    const outcome = skipCount ? 'skip' : validation.status === 'available' ? 'success' : 'failure';
    const days = updateModelDays(previous?.days, day, outcome);
    rows.push({
      provider: PROVIDER,
      model_id: validation.model,
      status: validation.status,
      first_seen_at: previous?.first_seen_at || now,
      last_seen_at: now,
      last_checked_at: now,
      consecutive_successes: days.lastOutcome === 'success' ? days.count : 0,
      consecutive_failures: days.lastOutcome === 'failure' ? days.count : 0,
      days,
      latency_ms: validation.latencyMs,
      last_error_code: validation.errorCode,
      last_error_message: validation.errorMessage,
      last_check: { probes: validation.probes, ...(validation.authCheck ? { authCheck: validation.authCheck } : {}) },
    });
  }

  const unavailable = validations.filter((item) => item.status !== 'available');
  const statusChanges = validations
    .filter((item) => candidateById.has(item.model) && candidateById.get(item.model)?.status !== item.status)
    .map((item) => ({
      model: item.model,
      from: candidateById.get(item.model)?.status,
      to: item.status,
    }));

  const nextStateById = new Map(trackedCandidates.map((row) => [row.model_id, row]));
  for (const row of rows) nextStateById.set(row.model_id, row);

  const stateCandidates = [...nextStateById.values()].filter(row => !ignored.has(row.model_id));
  for (const model_id of ignored) stateCandidates.push({ model_id, last_error_code: 'http_403' });
  const readyForReview = stateCandidates.filter(({ model_id: id, status, days }) =>
    !presets.has(id) && discovered.includes(id) && status === 'available' && days?.lastOutcome === 'success' && days.count >= 2
  ).map((row) => row.model_id);
  const suggestedRemovals = stateCandidates.filter(({ model_id: id, days }) =>
    presets.has(id) && days?.lastOutcome === 'failure' && days.count >= 3
  ).map((row) => row.model_id);

  const report = {
    provider: PROVIDER,
    dryRun,
    generatedAt: now,
    isInitialRun: !state.catalog,
    runBlocker,
    catalog,
    counts: {
      discovered: catalog.length,
      candidateModels: discovered.length,
      added: state.catalog ? catalogDiff.added.length : 0,
      missing: catalogDiff.missing.length,
      validated: validations.length,
      unavailable: unavailable.length,
    },
    discovered,
    added: state.catalog ? catalogDiff.added.filter(id => !ignored.has(id)) : [],
    missing: catalogDiff.missing,
    readyForReview,
    suggestedRemovals,
    unavailable,
    statusChanges,
    validations,
    stateCandidates,
  };
  await writeSummary(report);
  return report;
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  const dryRun = process.argv.includes('--dry-run');
  runValidator({ dryRun })
    .then((report) => {
      console.log(JSON.stringify(report.counts));
      if (!process.env.MODELSCOPE_API_KEY) console.log('未配置 MODELSCOPE_API_KEY：本次只抓取目录，不发送验证请求。');
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
