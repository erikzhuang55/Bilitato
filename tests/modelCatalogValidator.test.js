import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  classifyProbeResults,
  diffCatalog,
  isTargetTextModel,
  normalizeCatalog,
  parseJsonContent,
  prioritizeValidationTargets,
  updateModelDays,
  validateModelScopeApiKey,
} from '../scripts/modelCatalogValidator.js';

describe('model catalog validator', () => {
  it('normalizes and deduplicates the catalog', () => {
    expect(normalizeCatalog({ data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }, {}] })).toEqual(['a', 'b']);
  });

  it('detects added and missing models', () => {
    expect(diffCatalog(['a', 'b'], ['b', 'c'])).toEqual({
      added: ['a'],
      missing: ['c'],
      unchanged: ['b'],
    });
  });

  it('discovers text models outside the original publishers and skips specialist models', () => {
    expect(isTargetTextModel('deepseek-ai/DeepSeek-V4.1-Flash-1017')).toBe(true);
    expect(isTargetTextModel('meituan-longcat/LongCat-Flash-Chat')).toBe(true);
    expect(isTargetTextModel('MiniMax/MiniMax-M3.1-Flash')).toBe(true);
    expect(isTargetTextModel('mistralai/Mistral-Large-Instruct-2407')).toBe(true);
    expect(isTargetTextModel('ZhipuAI/GLM-5.2')).toBe(true);
    expect(isTargetTextModel('ZhipuAI/GLM-4.7-Flash')).toBe(false);
    expect(isTargetTextModel('Qwen/Qwen3.8-Flash-Next')).toBe(true);
    expect(isTargetTextModel('Qwen/Qwen-Image-Edit')).toBe(false);
    expect(isTargetTextModel('MusePublic/Qwen-Image-Edit')).toBe(false);
    expect(isTargetTextModel('XingChen-AGI/Xing4.1-Preview')).toBe(true);
    expect(isTargetTextModel('XingChen-AGI/Xing4.0-29B-Intent')).toBe(false);
    expect(isTargetTextModel('deepseek-ai/DeepSeek-V4.1-Flash:DashScope')).toBe(false);
  });

  it.each([
    'Qwen/Qwen3.5-122B-A10B',
    'Qwen/Qwen3.5-27B',
    'Qwen/Qwen3.5-35B-A3B',
    'Qwen/Qwen3.5-397B-A17B',
    'deepseek-ai/DeepSeek-V4-Pro-0813',
    'deepseek-ai/DeepSeek-V4-Flash-0731',
    'deepseek-ai/DeepSeek-V4-Pro',
    'deepseek-ai/DeepSeek-V4.1-Flash',
    'meituan-longcat/LongCat-Flash-Lite',
    'MiniMax/MiniMax-M3',
  ])('skips retired model %s even when the catalog still lists it', (model) => {
    expect(isTargetTextModel(model)).toBe(false);
  });

  it('parses plain and fenced JSON model output', () => {
    expect(parseJsonContent('{"ok":true}')).toEqual({ ok: true });
    expect(parseJsonContent('```json\n{"ok":true}\n```')).toEqual({ ok: true });
    expect(parseJsonContent('result: {"ok":true} done')).toEqual({ ok: true });
    expect(parseJsonContent('{"ok":true}\n额外说明 {不是 JSON}')).toEqual({ ok: true });
  });

  it('uses neutral provider failures before compatibility failures', () => {
    expect(classifyProbeResults([{ status: 'ok' }, { status: 'rate_limited' }])).toBe('rate_limited');
    expect(classifyProbeResults([{ status: 'ok' }, { status: 'incompatible' }])).toBe('incompatible');
    expect(classifyProbeResults([{ status: 'ok' }, { status: 'ok' }])).toBe('available');
  });

  it('validates never-checked and oldest-checked models first', () => {
    const candidates = new Map([
      ['recent', { last_checked_at: '2026-10-05T00:00:00.000Z' }],
      ['old', { last_checked_at: '2026-10-01T00:00:00.000Z' }],
      ['new', { last_checked_at: null }],
    ]);
    expect(prioritizeValidationTargets(['recent', 'old', 'new'], candidates)).toEqual(['new', 'old', 'recent']);
  });

  it('counts each Beijing date once and lets a same-day recovery replace a failure', () => {
    const first = updateModelDays(undefined, '2026-12-08', 'success');
    const fail = updateModelDays(first, '2026-12-09', 'failure');
    expect(updateModelDays(fail, '2026-12-09', 'failure').count).toBe(1);
    expect(updateModelDays(fail, '2026-12-10', 'skip')).toEqual(fail);
    const recovered = updateModelDays(fail, '2026-12-09', 'success');
    expect(recovered).toMatchObject({ lastOutcome: 'success', count: 2 });
    expect(updateModelDays(recovered, '2026-12-09', 'failure')).toEqual(recovered);
  });

  it('retries only the failed probe and flags a preset after a third distinct failure day', async () => {
    const newModel = 'AnotherVendor/GeneralChat';
    const preset = 'Qwen/Qwen3.8-Flash-Next';
    const excluded = 'deepseek-ai/DeepSeek-V4-Pro';
    const specialist = 'MusePublic/Qwen-Image-Edit';
    const calls = [];
    let rateLimited = false;
    const directory = await mkdtemp(join(tmpdir(), 'model-validator-'));
    const statePath = join(directory, 'state.json');
    const server = createServer(async (request, response) => {
      if (request.url === '/models') {
        response.end(JSON.stringify({ data: [newModel, preset, excluded, specialist].map(id => ({ id })) }));
        return;
      }
      let raw = '';
      for await (const part of request) raw += part;
      const body = JSON.parse(raw);
      const kind = body.stream ? 'stream' : body.messages[0].content.includes('JSON') ? 'json' : 'text';
      calls.push([body.model, kind]);
      if (body.model === preset) {
        response.writeHead(400).end(JSON.stringify({ error: { message: 'no provider supported' } }));
      } else if (body.model === newModel && kind === 'json' && !rateLimited) {
        rateLimited = true;
        response.writeHead(429, { 'Retry-After': '0' }).end('{}');
      } else if (kind === 'stream') {
        response.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n');
      } else {
        const content = kind === 'json' ? '{"ok":true,"items":[{"id":1}]}' : 'OK';
        response.end(JSON.stringify({ choices: [{ message: { content } }] }));
      }
    });
    try {
      await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
      await writeFile(statePath, JSON.stringify({
        catalog: [preset],
        candidates: [
          { model_id: preset, days: { lastDay: '2026-01-02', lastOutcome: 'failure', count: 2 } },
          { model_id: newModel, days: { lastDay: '2026-01-02', lastOutcome: 'success', count: 1 } },
        ],
      }));
      const script = fileURLToPath(new URL('../scripts/modelCatalogValidator.js', import.meta.url));
      await promisify(execFile)(process.execPath, [script], {
        cwd: directory,
        env: {
          ...process.env,
          MODELSCOPE_BASE_URL: 'http://127.0.0.1:' + server.address().port,
          MODELSCOPE_API_KEY: 'fixture',
          MODEL_VALIDATOR_STATE_PATH: statePath,
          MODEL_VALIDATOR_MAX_VALIDATIONS: '10',
        },
      });
      const report = JSON.parse(await readFile(join(directory, 'model-catalog-report.json'), 'utf8'));
      expect(calls.filter(([id]) => id === newModel)).toEqual([
        [newModel, 'text'], [newModel, 'json'], [newModel, 'json'], [newModel, 'stream'],
      ]);
      expect(calls.filter(([id]) => id === preset)).toEqual([[preset, 'text']]);
      expect(calls.some(([id]) => id === excluded || id === specialist)).toBe(false);
      expect(report.added).toEqual([newModel, specialist, excluded].sort());
      expect(report.readyForReview).toEqual([newModel]);
      expect(report.suggestedRemovals).toContain(preset);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('accepts only a plain ASCII ModelScope API key', () => {
    expect(validateModelScopeApiKey('  ms-token_123.example  ')).toBe('ms-token_123.example');
    expect(() => validateModelScopeApiKey('复制到剪贴板')).toThrow('请只复制 ModelScope 访问令牌本身');
    expect(() => validateModelScopeApiKey('token with spaces')).toThrow('请只复制 ModelScope 访问令牌本身');
  });

  it.each([[401, false], [401, true], [403, false]])('handles HTTP %i without stopping healthy runs (global=%s)', async (httpStatus, globalFailure) => {
    const affected = 'Qwen/Qwen3.8-Flash-Next';
    const reference = 'deepseek-ai/DeepSeek-V4.1-Flash-1017';
    const candidate = 'AnotherVendor/GeneralChat';
    const unavailable = 'AnotherVendor/UnavailableChat';
    const requests = [];
    const directory = await mkdtemp(join(tmpdir(), 'model-auth-'));
    const statePath = join(directory, 'state.json');
    const server = createServer(async (request, response) => {
      if (request.url === '/models') {
        response.end(JSON.stringify({ data: [affected, reference, candidate, unavailable].map(id => ({ id })) }));
        return;
      }
      let raw = '';
      for await (const part of request) raw += part;
      const body = JSON.parse(raw);
      requests.push(body.model);
      if (globalFailure || body.model === affected) {
        response.writeHead(httpStatus).end('{"msg":"access denied"}');
      } else if (body.model === unavailable) {
        response.writeHead(404).end('{}');
      } else if (body.stream) {
        response.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n');
      } else {
        const content = body.messages[0].content.includes('JSON') ? '{"ok":true,"items":[{"id":1}]}' : 'OK';
        response.end(JSON.stringify({ choices: [{ message: { content } }] }));
      }
    });
    try {
      await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
      await writeFile(statePath, JSON.stringify({ catalog: [affected, reference], candidates: [
        { model_id: reference, status: 'available', last_checked_at: '2026-01-02T00:00:00Z' },
      ] }));
      const script = fileURLToPath(new URL('../scripts/modelCatalogValidator.js', import.meta.url));
      await promisify(execFile)(process.execPath, [script], { cwd: directory, env: {
        ...process.env, MODELSCOPE_BASE_URL: 'http://127.0.0.1:' + server.address().port,
        MODELSCOPE_API_KEY: 'fixture', MODEL_VALIDATOR_STATE_PATH: statePath, MODEL_VALIDATOR_MAX_VALIDATIONS: '20',
      } });
      const report = JSON.parse(await readFile(join(directory, 'model-catalog-report.json'), 'utf8'));
      expect(report.runBlocker).toBe(globalFailure ? 'auth_error' : null);
      expect(requests.includes(candidate)).toBe(!globalFailure);
      const rejected = report.validations.find(item => item.errorCode === `http_${httpStatus}`);
      if (httpStatus === 403) {
        expect(rejected).toBeUndefined();
        expect(report.stateCandidates.find(item => item.model_id === affected)).toEqual({ model_id: affected, last_error_code: 'http_403' });
        await writeFile(statePath, JSON.stringify({ catalog: report.catalog, candidates: report.stateCandidates }));
        requests.length = 0;
        await promisify(execFile)(process.execPath, [script], { cwd: directory, env: {
          ...process.env, MODELSCOPE_BASE_URL: 'http://127.0.0.1:' + server.address().port,
          MODELSCOPE_API_KEY: 'fixture', MODEL_VALIDATOR_STATE_PATH: statePath,
        } });
        expect(requests).not.toContain(affected);
      } else {
        expect(rejected.authCheck.status).toBe(globalFailure ? 'auth_error' : 'ok');
        expect(report.stateCandidates.find(item => item.model_id === rejected.model).consecutive_failures).toBe(0);
      }
      if (!globalFailure) expect(report.stateCandidates.find(item => item.model_id === unavailable).consecutive_failures).toBe(1);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });
});
