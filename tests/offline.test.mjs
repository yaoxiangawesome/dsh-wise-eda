import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { defineTool } from '../lib/define-tool.js';
import { EasyEdaError, asError, fail } from '../lib/errors.js';
import {
  buildPythonCandidates,
  findPython,
  metaCachePath,
  normalizeLcsc,
  normalizeLcscProduct,
  pdfCachePath,
} from '../lib/lcsc.js';
import { writeExportFile } from '../lib/pcb.js';
import {
  canonical,
  confirmOrPreview,
  consumePlan,
  issuePlan,
  peekPlan,
  planKey,
  resetState,
} from '../lib/state.js';
import { apply } from '../index.js';
import {
  clearLessons,
  deleteLesson,
  findRelevantLessons,
  injectLessonDescriptions,
  lessonRecordingHint,
  listLessons,
  recordLesson,
} from '../lib/lessons.js';

function expectCode(fn, code) {
  assert.throws(fn, (error) => error instanceof EasyEdaError && error.code === code);
}

test('defineTool compiles the fixed author DSL to JSON Schema without losing metadata', async () => {
  const definition = defineTool({
    name: 'example_tool',
    description: 'offline schema test',
    parameters: {
      action: { type: 'string', required: true, enum: ['read', 'write'], description: 'action' },
      ids: { type: 'array', items: { type: 'string' }, description: 'ids' },
      layers: { type: 'array', items: { type: 'integer' }, description: 'layers' },
      limit: { type: 'integer', default: 5, description: 'limit' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    timeoutMs: 1234,
    execute: async () => 'ok',
  });

  assert.equal(definition.name, 'example_tool');
  assert.equal(definition.timeoutMs, 1234);
  assert.deepEqual(definition.parameters.required, ['action']);
  assert.deepEqual(definition.parameters.properties.action.enum, ['read', 'write']);
  assert.deepEqual(definition.parameters.properties.ids.items, { type: 'string' });
  assert.deepEqual(definition.parameters.properties.layers.items, { type: 'integer' });
  assert.equal(definition.parameters.properties.limit.default, 5);
  assert.equal(definition.output.schema.type, 'string');
  assert.equal(await definition.execute(), 'ok');
});

test('defineTool rejects malformed schemas instead of silently widening them', () => {
  const base = {
    name: 'bad',
    description: 'bad',
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => 'x',
  };
  assert.throws(() => defineTool({ ...base, parameters: { a: { type: 'array' } } }), /array requires items/);
  assert.throws(() => defineTool({ ...base, parameters: { a: { type: 'strng' } } }), /unsupported type/);
  assert.throws(() => defineTool({ ...base, parameters: { a: { type: 'string', properties: {} } } }), /unsupported schema key/);
  assert.throws(() => defineTool({ ...base, parameters: { a: { type: 'string', required: false } } }), /required must be true/);
  assert.throws(() => defineTool({ ...base, timeoutMs: 0 }), /positive finite number/);
});

test('plugin registers exactly thirteen validated tools and no arbitrary-code parameter', () => {
  const tools = [];
  const ctx = {
    effect(factory) {
      const cleanup = factory();
      if (typeof cleanup === 'function') cleanup();
    },
    tools: { register(definition) { tools.push(definition); } },
  };
  apply(ctx);
  assert.deepEqual(tools.map((tool) => tool.name), [
    'easyeda_connection',
    'easyeda_read',
    'easyeda_part_search',
    'easyeda_part_info',
    'easyeda_datasheet',
    'easyeda_schematic_edit',
    'easyeda_schematic_verify',
    'easyeda_pcb_edit',
    'easyeda_pcb_verify',
    'easyeda_lesson_record',
    'easyeda_lesson_list',
    'easyeda_lesson_delete',
    'easyeda_lesson_clear',
  ]);
  assert.equal(tools.every((tool) => tool.name.startsWith('easyeda_')), true);
  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object');
    assert.equal(typeof tool.execute, 'function');
    assert.equal(tool.output.schema.type, 'string');
    assert.equal(Object.hasOwn(tool.parameters.properties, 'code'), false);
    assert.equal(Object.hasOwn(tool.parameters.properties, 'script'), false);
    assert.equal(Object.hasOwn(tool.parameters.properties, 'command'), false);
  }
  for (const name of ['easyeda_schematic_edit', 'easyeda_pcb_edit', 'easyeda_schematic_verify', 'easyeda_pcb_verify']) {
    const tool = tools.find((item) => item.name === name);
    assert.deepEqual(tool.parameters.required, ['action']);
    assert.ok(tool.parameters.properties.action.enum.length >= 3);
  }
  const schematic = tools.find((item) => item.name === 'easyeda_schematic_edit');
  assert.ok(schematic.parameters.properties.action.enum.includes('power_flag'));
  assert.ok(!schematic.parameters.properties.action.enum.includes('eval'));
  const record = tools.find((item) => item.name === 'easyeda_lesson_record');
  assert.deepEqual(record.parameters.required, ['summary']);
  assert.equal(record.parameters.properties.tool.type, 'string');
  const lessonTools = tools.filter((item) => item.name.startsWith('easyeda_lesson_'));
  assert.equal(lessonTools.length, 4);
  for (const tool of lessonTools) {
    assert.equal(Object.hasOwn(tool.parameters.properties, 'file'), false);
    assert.equal(Object.hasOwn(tool.parameters.properties, 'path'), false);
    assert.equal(Object.hasOwn(tool.parameters.properties, 'code'), false);
  }
});

test('package metadata is publishable, branded Wise EDA, and excludes tests from npm files', async () => {
  const packageJson = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(packageJson.name, 'dsh-wise-eda');
  assert.equal(packageJson.version, '0.2.0');
  assert.equal(packageJson.private, undefined);
  assert.match(packageJson.description, /^Wise EDA：/);
  assert.equal(packageJson.license, 'MIT');
  for (const keyword of ['dsh-plugin', 'deepseek-harness', 'easyeda', 'lceda', '嘉立创EDA', 'pcb', 'schematic', 'datasheet']) {
    assert.ok(packageJson.keywords.includes(keyword));
  }
  assert.equal(packageJson.repository.url, 'git+https://github.com/yaoxiangawesome/dsh-wise-eda.git');
  assert.equal(packageJson.homepage, 'https://github.com/yaoxiangawesome/dsh-wise-eda#readme');
  assert.equal(packageJson.bugs.url, 'https://github.com/yaoxiangawesome/dsh-wise-eda/issues');
  assert.equal(packageJson.author.name, 'Wise');
  assert.equal(packageJson.author.email, '318127803+yaoxiangawesome@users.noreply.github.com');
  assert.equal(packageJson.engines.dsh, '^0.3.0-rc.5');
  assert.equal(packageJson.dependencies, undefined);
  assert.equal(packageJson.devDependencies, undefined);
  assert.equal(packageJson.dsh.bundle.patch, './cordis.patch.yml');
  assert.ok(packageJson.files.includes('LICENSE'));
  assert.equal(packageJson.files.includes('tests'), false);
  assert.equal(packageJson.files.includes('cache'), false);
  assert.equal(packageJson.files.includes('dist'), false);
});

test('public metadata, locale, and license carry the Wise EDA identity', async () => {
  const [zh, en, license, patch] = await Promise.all([
    fs.readFile(new URL('../locale/zh.json', import.meta.url), 'utf8'),
    fs.readFile(new URL('../locale/en.json', import.meta.url), 'utf8'),
    fs.readFile(new URL('../LICENSE', import.meta.url), 'utf8'),
    fs.readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8'),
  ]);
  assert.equal(JSON.parse(zh).meta.title, 'Wise EDA');
  assert.equal(JSON.parse(en).meta.title, 'Wise EDA');
  assert.match(license, /^MIT License\n/);
  assert.match(license, /Copyright \(c\) 2026 Wise/);
  assert.match(patch, /id: dsh-wise-eda/);
  assert.match(patch, /name: dsh-wise-eda/);
});

test('Python discovery checks env, DSH runtime, PATH python, then py -3 in that order', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wise-eda-python-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const runtimePython = path.join(dir, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe');
  await fs.mkdir(path.dirname(runtimePython), { recursive: true });
  await fs.writeFile(runtimePython, '');
  const candidates = buildPythonCandidates({
    env: { DSH_HOME: dir, DSH_WISE_EDA_PYTHON: '"C:\\custom\\python.exe"' },
    platform: 'win32',
    home: dir,
  });
  assert.deepEqual(candidates.map((item) => item.source), ['env:DSH_WISE_EDA_PYTHON', 'dsh-runtime', 'path-python', 'py-launcher']);
  assert.equal(candidates[0].command, 'C:\\custom\\python.exe');
  assert.equal(candidates[1].command, runtimePython);
  assert.deepEqual(candidates[2], { command: 'python', args: [], source: 'path-python', label: 'python' });
  assert.deepEqual(candidates[3].args, ['-3']);

  const legacy = buildPythonCandidates({
    env: { DSH_HOME: dir, DSH_EASYEDA_PYTHON: 'C:\\legacy\\python.exe', PATH: '' },
    platform: 'win32',
    home: dir,
  });
  assert.equal(legacy[0].source, 'env:DSH_EASYEDA_PYTHON');
  assert.equal(legacy[0].command, 'C:\\legacy\\python.exe');
  assert.equal(legacy.some((item) => item.source === 'dsh-runtime' && item.command === runtimePython), true);
});

test('Python discovery fails explicitly when no usable interpreter is found', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wise-eda-no-python-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fakeSpawnMissing = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    setImmediate(() => child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })));
    return child;
  };
  await assert.rejects(
    findPython({
      env: { DSH_HOME: dir, DSH_WISE_EDA_PYTHON: path.join(dir, 'missing-python.exe') },
      platform: 'win32',
      home: dir,
      spawnImpl: fakeSpawnMissing,
    }),
    (error) => error.code === 'PYTHON_NOT_FOUND'
      && /找不到可用于数据手册搜索的 Python 3/.test(error.message)
      && /DSH_WISE_EDA_PYTHON/.test(error.message)
      && /已依次尝试/.test(error.message)
      && /未找到可执行文件/.test(error.message),
  );
});

test('errors preserve machine-readable codes and wrap unknown failures', () => {
  expectCode(() => fail('BAD_THING', 'detail'), 'BAD_THING');
  try {
    fail('WITH_DETAIL', 'message', { reason: 'x' });
  } catch (error) {
    assert.equal(error.name, 'EasyEdaError');
    assert.equal(error.code, 'WITH_DETAIL');
    assert.deepEqual(error.detail, { reason: 'x' });
    assert.equal(asError(error), error);
  }
  const wrapped = asError(new Error('boom'));
  assert.equal(wrapped.code, 'EASYEDA_ERROR');
  assert.match(wrapped.message, /boom/);
  assert.match(asError('text').message, /EASYEDA_ERROR: text/);
});

test('LCSC code normalization is strict and case-insensitive', () => {
  assert.equal(normalizeLcsc(' c25804 '), 'C25804');
  assert.equal(normalizeLcsc('C1'), 'C1');
  for (const code of ['', '25804', 'C', 'C12x', 'X123', 'C1234567890123', null]) {
    expectCode(() => normalizeLcsc(code), 'INVALID_LCSC_ID');
  }
  assert.equal(path.basename(pdfCachePath('c25804')), 'C25804.pdf');
  assert.equal(path.basename(metaCachePath('c25804')), 'C25804.meta.json');
});

test('LCSC product normalization keeps only source fields and structured parameters', () => {
  const result = normalizeLcscProduct({
    productCode: 'C25804',
    productModel: '0603WAF1002T5E',
    brandNameEn: 'UNI-ROYAL',
    productIntroEn: 'Thick film resistor',
    productDescEn: 'EN description',
    productDescZh: '中文描述',
    encapStandard: '0603',
    productUnit: 'pcs',
    minBuyNumber: 10,
    stockNumber: 12345,
    pdfUrl: 'https://example.invalid/returned-by-api.pdf',
    paramVOList: [
      { paramName: '阻值', paramNameEn: 'Resistance', paramValue: '10kΩ', paramValueEn: '10kΩ', isMain: true },
    ],
  });
  assert.equal(result.lcscId, 'C25804');
  assert.equal(result.model, '0603WAF1002T5E');
  assert.equal(result.brand, 'UNI-ROYAL');
  assert.equal(result.package, '0603');
  assert.equal(result.stock, 12345);
  assert.equal(result.datasheetUrl, 'https://example.invalid/returned-by-api.pdf');
  assert.deepEqual(result.parameters, [
    { name: '阻值', nameEn: 'Resistance', value: '10kΩ', valueEn: '10kΩ', main: true },
  ]);
  assert.match(result.sourceUrl, /productCode=C25804$/);
  assert.equal(normalizeLcscProduct({ productCode: 'C1' }).parameters.length, 0);
});

test('canonical planning keys ignore control fields and are object-order independent', () => {
  const argsA = { net: 'SIG_A', x: 1, y: 2, sessionId: 's1', planToken: 'ignored' };
  const argsB = { y: 2, x: 1, net: 'SIG_A', sessionId: 'other', planToken: 'also-ignored' };
  const keyA = planKey('easyeda_pcb_edit', 'route', 's1', argsA);
  assert.equal(keyA, planKey('easyeda_pcb_edit', 'route', 's1', argsB));
  assert.notEqual(keyA, planKey('easyeda_pcb_edit', 'via', 's1', argsA));
  assert.notEqual(keyA, planKey('easyeda_schematic_edit', 'route', 's1', argsA));
  assert.notEqual(keyA, planKey('easyeda_pcb_edit', 'route', 's2', argsA));
  assert.notEqual(keyA, planKey('easyeda_pcb_edit', 'route', 's1', { ...argsA, x: 9 }));
  assert.equal(planKey('t', 'a', 's', { skip: undefined, x: 1 }), planKey('t', 'a', 's', { x: 1, extra: undefined }));
  assert.equal(canonical({ b: [{ z: 1, a: 2 }], a: null }), '{"a":null,"b":[{"a":2,"z":1}]}');
});

test('plan tokens are opaque, one-shot, scoped, and expire after thirty minutes', () => {
  resetState();
  const before = Date.now();
  const issued = issuePlan('easyeda_pcb_edit', 'the-key', { payload: { x: 1 } });
  assert.match(issued.token, /^eplan_[0-9a-f]{24}$/);
  assert.ok(Date.parse(issued.expiresAt) >= before + 30 * 60 * 1000);
  assert.deepEqual(peekPlan(issued.token, 'easyeda_pcb_edit', 'the-key').payload, { payload: { x: 1 } });
  expectCode(() => peekPlan(issued.token, 'easyeda_schematic_edit', 'the-key'), 'PLAN_MISMATCH');
  expectCode(() => peekPlan(issued.token, 'easyeda_pcb_edit', 'other-key'), 'PLAN_MISMATCH');
  consumePlan(issued.token);
  expectCode(() => peekPlan(issued.token, 'easyeda_pcb_edit', 'the-key'), 'PLAN_NOT_FOUND');

  const expiring = issuePlan('easyeda_pcb_edit', 'expiry-key', {});
  const realNow = Date.now;
  try {
    Date.now = () => before + 30 * 60 * 1000 + 1;
    expectCode(() => peekPlan(expiring.token, 'easyeda_pcb_edit', 'expiry-key'), 'PLAN_EXPIRED');
  } finally {
    Date.now = realNow;
  }
  expectCode(() => peekPlan(expiring.token, 'easyeda_pcb_edit', 'expiry-key'), 'PLAN_NOT_FOUND');
});

test('confirmOrPreview never builds twice and only commits with matching token', async () => {
  resetState();
  const session = { sessionId: 'visible-test-session' };
  const args = { action: 'route', net: 'SIG_A', x1: 1, y1: 2, x2: 3, y2: 4 };
  let builds = 0;
  let commits = 0;
  const build = async () => {
    builds += 1;
    return { payload: { op: 'route', net: 'SIG_A' }, changes: [{ from: null, to: 'track' }], warnings: ['keep original parameters'] };
  };
  const preview = await confirmOrPreview({ tool: 'easyeda_pcb_edit', action: 'route', args, sessionId: session, build });
  assert.equal(preview.commit, false);
  assert.equal(preview.response.status, 'pending_confirmation');
  assert.equal(preview.response.changes.length, 1);
  assert.deepEqual(preview.response.warnings, ['keep original parameters']);
  assert.equal(builds, 1);
  assert.equal(commits, 0);

  expectCode(() => peekPlan(preview.response.planToken, 'easyeda_pcb_edit', ''), 'PLAN_MISMATCH');
  await assert.rejects(
    confirmOrPreview({ tool: 'easyeda_pcb_edit', action: 'route', args: { ...args, x2: 99, planToken: preview.response.planToken }, sessionId: session, build }),
    (error) => error.code === 'PLAN_MISMATCH',
  );
  assert.equal(builds, 1);

  const commit = await confirmOrPreview({
    tool: 'easyeda_pcb_edit', action: 'route', args: { ...args, planToken: preview.response.planToken }, sessionId: session, build,
  });
  assert.equal(commit.commit, true);
  assert.deepEqual(commit.payload, { op: 'route', net: 'SIG_A' });
  commits += 1;
  assert.equal(builds, 1);
  assert.equal(commits, 1);
  await assert.rejects(
    confirmOrPreview({ tool: 'easyeda_pcb_edit', action: 'route', args: { ...args, planToken: preview.response.planToken }, sessionId: session, build }),
    (error) => error.code === 'PLAN_NOT_FOUND',
  );
  assert.equal(builds, 1);
});

test('writeExportFile is exclusive, stays in its directory, and writes exact bytes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wise-eda-test-'));
  try {
    const bytes = Buffer.from([0, 1, 2, 3, 255]);
    const written = await writeExportFile(dir, 'gerber.zip', bytes.toString('base64'));
    assert.equal(written, path.join(dir, 'gerber.zip'));
    assert.deepEqual(await fs.readFile(written), bytes);
    await assert.rejects(writeExportFile(dir, 'gerber.zip', bytes.toString('base64')), (error) => error.code === 'EXPORT_EXISTS');
    assert.deepEqual(await fs.readFile(written), bytes);

    const noEscape = await writeExportFile(dir, '../outside.txt', Buffer.from('hidden').toString('base64'));
    assert.equal(path.dirname(noEscape), dir);
    assert.equal(path.basename(noEscape), 'outside.txt');
    assert.equal(await fs.readFile(noEscape, 'utf8'), 'hidden');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function tempLessonFile(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wise-eda-lessons-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'lessons.json');
}

function registerTools(t, file) {
  const old = process.env.DSH_EASYEDA_LESSONS_FILE;
  if (file === undefined) delete process.env.DSH_EASYEDA_LESSONS_FILE;
  else process.env.DSH_EASYEDA_LESSONS_FILE = file;
  t.after(() => {
    if (old === undefined) delete process.env.DSH_EASYEDA_LESSONS_FILE;
    else process.env.DSH_EASYEDA_LESSONS_FILE = old;
  });
  const tools = [];
  const ctx = {
    effect(factory) { factory(); },
    tools: { register(definition) { tools.push(definition); } },
  };
  apply(ctx);
  return tools;
}

test('lesson store is readable, sanitized, deduplicated, and only stores allowlisted fields', async (t) => {
  const file = await tempLessonFile(t);
  const first = await recordLesson({
    summary: 'NET_NOT_FOUND means verify the exact existing net name first',
    details: '触发条件：预览 PCB 走线时网络不存在。\n路径 C:\\Users\\alice\\secret-project\\demo.epro 不得保存\n会话 11111111-2222-3333-4444-555555555555 不得保存\n正确做法：先 easyeda_read 读当前网络，再使用完全相同的网络名。',
    tool: 'easyeda_pcb_edit', action: 'route', errorCode: 'net_not_found', tags: ['NET', 'route'],
  }, { file });
  assert.equal(first.status, 'recorded');
  assert.equal(first.deduplicated, false);
  assert.match(first.lesson.id, /^lesson_[0-9a-f]{12}$/);
  assert.equal(first.lesson.errorCode, 'NET_NOT_FOUND');
  assert.deepEqual(first.lesson.tags, ['net', 'route']);
  assert.equal(first.total, 1);

  const rawText = await fs.readFile(file, 'utf8');
  assert.doesNotMatch(rawText, /alice|secret-project|demo\.epro|11111111-2222-3333-4444-555555555555/);
  assert.match(rawText, /<path>|<id>/);
  const raw = JSON.parse(rawText);
  assert.equal(raw.version, 1);
  assert.equal(raw.lessons.length, 1);
  assert.deepEqual(Object.keys(raw.lessons[0]).sort(), ['action', 'createdAt', 'details', 'errorCode', 'id', 'seen', 'summary', 'tags', 'tool', 'updatedAt'].sort());
  assert.equal(Object.hasOwn(raw.lessons[0], 'sessionId'), false);
  assert.equal(Object.hasOwn(raw.lessons[0], 'project'), false);
  assert.equal(Object.hasOwn(raw.lessons[0], 'arguments'), false);

  const second = await recordLesson({
    summary: '  net_not_found MEANS verify   the exact existing net name first ',
    details: '补充：先确认当前激活的是 PCB，再读正确网络。',
    tool: 'easyeda_pcb_edit', action: 'route', errorCode: 'NET_NOT_FOUND', tags: ['route', 'beginner'],
  }, { file });
  assert.equal(second.status, 'updated');
  assert.equal(second.deduplicated, true);
  assert.equal(second.lesson.id, first.lesson.id);
  assert.equal(second.lesson.seen, 2);
  assert.equal(second.total, 1);
  assert.deepEqual(second.lesson.tags, ['net', 'route', 'beginner']);
  assert.match(second.lesson.details, /补充：/);
  const listed = await listLessons({ query: 'exact existing' }, { file });
  assert.equal(listed.total, 1);
  assert.equal(listed.matched, 1);
  assert.equal(listed.lessons.length, 1);
  assert.equal(listed.file, file);

  const third = await recordLesson({
    summary: 'Before routing read the active document type',
    tool: 'easyeda_pcb_edit', action: 'route', errorCode: 'WRONG_DOCUMENT_TYPE', tags: ['route'],
  }, { file });
  assert.equal(third.status, 'recorded');
  assert.equal(third.total, 2);
  assert.equal((await listLessons({ tool: 'easyeda_pcb_edit', action: 'route' }, { file })).total, 2);
  assert.equal((await listLessons({ errorCode: 'WRONG_DOCUMENT_TYPE' }, { file })).matched, 1);
  assert.equal((await listLessons({ tag: 'beginner' }, { file })).matched, 1);

  const removed = await deleteLesson(third.lesson.id, { file });
  assert.equal(removed.status, 'deleted');
  assert.equal(removed.remaining, 1);
  const cleared = await clearLessons({ file });
  assert.equal(cleared.status, 'cleared');
  assert.equal(cleared.deleted, 1);
  const empty = await listLessons({}, { file });
  assert.equal(empty.total, 0);
  assert.equal(empty.lessons.length, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).lessons, []);
});

test('corrupt lesson store reports an explicit error and is never overwritten', async (t) => {
  const file = await tempLessonFile(t);
  const broken = '{"version":1,"lessons":[{"id":"lesson_000000000000"}';
  await fs.writeFile(file, broken, 'utf8');
  await assert.rejects(listLessons({}, { file }), (error) => error.code === 'LESSON_STORE_CORRUPT');
  await assert.rejects(recordLesson({ summary: '不会覆盖坏文件' }, { file }), (error) => error.code === 'LESSON_STORE_CORRUPT');
  assert.equal(await fs.readFile(file, 'utf8'), broken);
});

test('lesson retrieval is scoped by tool/action/error and injects into a fresh registration', async (t) => {
  const file = await tempLessonFile(t);
  const target = await recordLesson({
    summary: 'PCB route requires a network name that already exists',
    details: '查看当前 PCB 的 nets；不要自造信号名。',
    tool: 'easyeda_pcb_edit', action: 'route', errorCode: 'NET_NOT_FOUND', tags: ['route', 'net'],
  }, { file });
  const unrelated = await recordLesson({
    summary: 'PDF search returns no hits for a nonexistent keyword',
    details: '确认 C 编号和关键词。',
    tool: 'easyeda_datasheet', action: 'search', errorCode: 'PDF_NO_MATCH', tags: ['pdf'],
  }, { file });
  const general = await recordLesson({
    summary: 'Double-check board geometry before DRC',
    tool: 'general', tags: ['drc', 'geometry'],
  }, { file });
  assert.ok(target.lesson.id && unrelated.lesson.id && general.lesson.id);

  const relevant = await findRelevantLessons({ tool: 'easyeda_pcb_edit', action: 'route', errorCode: 'NET_NOT_FOUND' }, { file });
  assert.equal(relevant.length, 1);
  assert.equal(relevant[0].id, target.lesson.id);
  assert.ok(relevant[0].reasons.includes('same_tool'));
  assert.ok(relevant[0].reasons.includes('same_action'));
  assert.ok(relevant[0].reasons.includes('same_error'));
  assert.equal((await findRelevantLessons({ tool: 'easyeda_part_info', action: 'info' }, { file })).length, 0);
  const genericDrc = await findRelevantLessons({ tool: 'easyeda_pcb_verify', action: 'drc', queryText: 'geometry DRC', threshold: 4 }, { file });
  assert.ok(genericDrc.some((item) => item.id === general.lesson.id));

  // A fresh apply() with no in-memory state loads the persisted file into the
  // tool description before the first call in that new session.
  const tools = registerTools(t, file);
  const pcbEdit = tools.find((item) => item.name === 'easyeda_pcb_edit');
  assert.match(pcbEdit.description, /PCB route requires a network name that already exists/);
  assert.doesNotMatch(tools.find((item) => item.name === 'easyeda_datasheet').description, /PCB route requires/);
  assert.match(injectLessonDescriptions('base', 'easyeda_pcb_edit', { file }), /本机经验库自动注入/);
});

test('errors always carry a lesson-record hint; stored similar lesson and API schema are injected', async (t) => {
  const file = await tempLessonFile(t);
  let tools = registerTools(t, file);
  const connection = tools.find((item) => item.name === 'easyeda_connection');
  let first;
  try { await connection.execute({ action: 'unknown_action' }); }
  catch (error) { first = error.message; }
  assert.match(first, /\[UNKNOWN_ACTION\]/);
  assert.match(first, /easyeda_lesson_record/);
  assert.match(first, /tool:"easyeda_connection"/);
  assert.match(first, /action:"unknown_action"/);
  assert.match(first, /errorCode:"UNKNOWN_ACTION"/);
  assert.match(first, /不要把工程名、文件路径、会话 ID 或私密内容写进去/);

  const saved = await recordLesson({
    summary: 'easyeda_connection only accepts doctor, sessions, use, or current',
    details: '未知 action 不会连接 EDA，也不会产生任何修改。',
    tool: 'easyeda_connection', action: 'unknown_action', errorCode: 'UNKNOWN_ACTION', tags: ['connection'],
  }, { file });
  assert.equal(saved.status, 'recorded');
  tools = registerTools(t, file);
  const fresh = tools.find((item) => item.name === 'easyeda_connection');
  assert.match(fresh.description, /easyeda_connection only accepts doctor/);
  let second;
  try { await fresh.execute({ action: 'unknown_action' }); }
  catch (error) { second = error.message; }
  assert.match(second, /本机经验库自动检索/);
  assert.match(second, /easyeda_connection only accepts doctor/);
  assert.match(second, /easyeda_lesson_record/);
  assert.ok(second.length > first.length);
  assert.match(lessonRecordingHint({ tool: 'easyeda_read', action: 'read', errorCode: 'NO_VISIBLE_SESSION' }), /summary:"用一句话写通用教训"/);
});

test('lesson delete and clear require the two-stage plan token and never touch EDA', async (t) => {
  const file = await tempLessonFile(t);
  resetState();
  const a = await recordLesson({ summary: 'Lesson A for delete', tool: 'easyeda_read' }, { file });
  const tools = registerTools(t, file);
  const remove = tools.find((item) => item.name === 'easyeda_lesson_delete');
  const clear = tools.find((item) => item.name === 'easyeda_lesson_clear');
  const listing = tools.find((item) => item.name === 'easyeda_lesson_list');

  const preview = JSON.parse(await remove.execute({ id: a.lesson.id }));
  assert.equal(preview.status, 'pending_confirmation');
  assert.equal(preview.changes[0].kind, 'delete_lesson');
  assert.equal(preview.changes[0].id, a.lesson.id);
  assert.match(preview.planToken, /^eplan_/);
  assert.equal((await listLessons({}, { file })).total, 1);
  await assert.rejects(remove.execute({ id: 'lesson_ffffffffffff', planToken: preview.planToken }), /PLAN_MISMATCH/);
  assert.equal((await listLessons({}, { file })).total, 1);
  const deleted = JSON.parse(await remove.execute({ id: a.lesson.id, planToken: preview.planToken }));
  assert.equal(deleted.status, 'deleted');
  assert.equal(deleted.remaining, 0);
  await assert.rejects(remove.execute({ id: a.lesson.id, planToken: preview.planToken }), /PLAN_NOT_FOUND/);

  const noop = JSON.parse(await clear.execute({}));
  assert.equal(noop.status, 'noop');
  assert.equal(noop.deleted, 0);
  const b = await recordLesson({ summary: 'Lesson B for clear', tool: 'easyeda_read' }, { file });
  const c = await recordLesson({ summary: 'Lesson C for clear', tool: 'easyeda_read' }, { file });
  assert.ok(b.lesson.id && c.lesson.id);
  const clearPreview = JSON.parse(await clear.execute({}));
  assert.equal(clearPreview.status, 'pending_confirmation');
  assert.equal(clearPreview.changes[0].count, 2);
  await assert.rejects(clear.execute({ planToken: 'eplan_wrong' }), /PLAN_NOT_FOUND/);
  assert.equal((await listLessons({}, { file })).total, 2);
  const cleared = JSON.parse(await clear.execute({ planToken: clearPreview.planToken }));
  assert.equal(cleared.status, 'cleared');
  assert.equal(cleared.deleted, 2);
  assert.equal((await listLessons({}, { file })).total, 0);
  const finalList = JSON.parse(await listing.execute({}));
  assert.equal(finalList.total, 0);
  assert.equal(finalList.file, file);
});
