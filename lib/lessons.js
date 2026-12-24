/**
 * Local lessons (v1): small, private, dependency-free JSON store.
 *
 * Only the fields below are persisted. The recorder never captures sessions,
 * projects, tool arguments or error stacks. Free text is checked for path-like
 * material and opaque IDs and those fragments are redacted before writing.
 */
import { createHash, randomBytes } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EasyEdaError, fail } from './errors.js';

export const LESSON_VERSION = 1;
export const MAX_LESSONS = 200;
export const MAX_SUMMARY = 400;
export const MAX_DETAILS = 2000;
export const MAX_TAGS = 12;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL_PATTERN = /^easyeda_[a-z0-9_]+$/;
const ACTION_PATTERN = /^[a-z0-9_]{1,48}$/;
const ERROR_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const TAG_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,31}$/u;

let writeQueue = Promise.resolve();

export function lessonsFilePath() {
  const override = process.env.DSH_EASYEDA_LESSONS_FILE;
  return override ? path.resolve(override) : path.join(ROOT, 'cache', 'lessons.json');
}

function emptyStore() {
  return { version: LESSON_VERSION, updatedAt: null, lessons: [] };
}

function pathOf(options) {
  return options?.file ? path.resolve(options.file) : lessonsFilePath();
}

function clean(text, multiline = false) {
  let value = String(text ?? '').replace(/\r\n?/g, '\n');
  // A drive-letter, UNC or file URL fragment: drop to end of line so paths
  // containing spaces cannot leak a partial suffix.
  value = value.replace(/(?:[A-Za-z]:[\\/]|\\\\[^\s\\]+\\|file:\/\/)[^\n]*/gi, '<path>');
  // Common POSIX home/system locations when they begin a token.
  value = value.replace(/(^|[\s(])\/(?:Users|home|tmp|var|etc|opt|mnt|d|e|f)\/[^\s)"'<>]+/g, '$1<path>');
  value = value.replace(/\bhttps?:\/\/[^\s)"'<>]+/gi, '<url>');
  // Session, project and other opaque UUID-like identifiers are not lessons.
  value = value.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>');
  if (multiline) {
    value = value.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  } else {
    value = value.replace(/\s+/g, ' ').trim();
  }
  return value;
}

function failShape(message) {
  fail('LESSON_STORE_CORRUPT', '本机经验文件不可读或格式不受支持：' + message + '。文件不会被自动覆盖；请用 easyeda_lesson_list 检查，必要时由用户修复或移除该文件。');
}

function validateStoredEntry(entry, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) failShape(`第 ${index + 1} 条不是对象`);
  if (typeof entry.id !== 'string' || !/^lesson_[0-9a-f]{12}$/.test(entry.id)) failShape(`第 ${index + 1} 条 id 无效`);
  if (typeof entry.summary !== 'string' || !entry.summary.trim()) failShape(`第 ${index + 1} 条缺少 summary`);
  const out = {
    id: entry.id,
    summary: entry.summary,
    details: typeof entry.details === 'string' ? entry.details : '',
    tool: typeof entry.tool === 'string' ? entry.tool : 'general',
    action: typeof entry.action === 'string' ? entry.action : null,
    errorCode: typeof entry.errorCode === 'string' ? entry.errorCode : null,
    tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === 'string') : [],
    createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : null,
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
    seen: Number.isInteger(entry.seen) && entry.seen > 0 ? entry.seen : 1,
  };
  return out;
}

function parseStore(text) {
  let raw;
  try { raw = JSON.parse(text); }
  catch { failShape('不是合法 JSON'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) failShape('根节点不是对象');
  if (raw.version !== LESSON_VERSION) failShape(`version 必须为 ${LESSON_VERSION}`);
  if (!Array.isArray(raw.lessons)) failShape('lessons 不是数组');
  const ids = new Set();
  const lessons = raw.lessons.map((entry, index) => {
    const item = validateStoredEntry(entry, index);
    if (ids.has(item.id)) failShape(`发现重复 id ${item.id}`);
    ids.add(item.id);
    return item;
  });
  return { version: LESSON_VERSION, updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null, lessons };
}

export async function loadLessons(options = {}) {
  const file = pathOf(options);
  let text;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return { file, ...emptyStore() };
    fail('LESSON_STORE_IO', `读取本机经验文件失败：${error?.message || String(error)}`);
  }
  return { file, ...parseStore(text) };
}

function loadLessonsSync(options = {}) {
  const file = pathOf(options);
  let text;
  try { text = fsSync.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return { file, ...emptyStore() };
    throw error;
  }
  return { file, ...parseStore(text) };
}

async function writeStore(store, options = {}) {
  const file = pathOf(options);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const body = JSON.stringify({ version: LESSON_VERSION, updatedAt: new Date().toISOString(), lessons: store.lessons }, null, 2) + '\n';
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temp, body, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temp, file);
  } catch (error) {
    try { await fs.unlink(temp); } catch { /* best effort cleanup */ }
    fail('LESSON_STORE_IO', `写入本机经验文件失败：${error?.message || String(error)}`);
  }
}

function serial(task) {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => { /* keep the queue alive after a failed task */ });
  return next;
}

function normalizeTool(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return 'general';
  if (text === 'general') return text;
  if (!TOOL_PATTERN.test(text)) fail('INVALID_LESSON_TOOL', 'tool 必须是 general 或 easyeda_ 开头的工具名。');
  return text;
}

function normalizeAction(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const text = String(value).trim().toLowerCase();
  if (!ACTION_PATTERN.test(text)) fail('INVALID_LESSON_ACTION', 'action 只能包含字母、数字和下划线，最长 48 个字符。');
  return text;
}

function normalizeErrorCode(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const text = String(value).trim().toUpperCase();
  if (!ERROR_PATTERN.test(text)) fail('INVALID_LESSON_ERROR_CODE', 'errorCode 只能包含大写字母、数字和下划线，最长 64 个字符。');
  return text;
}

export function normalizeLessonTags(value) {
  if (value === undefined || value === null) return [];
  const source = Array.isArray(value) ? value : [value];
  if (source.length > MAX_TAGS) fail('TOO_MANY_LESSON_TAGS', `tags 最多 ${MAX_TAGS} 个。`);
  const out = [];
  for (const raw of source) {
    const text = clean(raw).toLowerCase();
    if (!text) continue;
    if (!TAG_PATTERN.test(text)) fail('INVALID_LESSON_TAG', `标签「${text.slice(0, 40)}」不合规：每项不超过 32 字符，只能含字母、数字、汉字、点、横线或下划线。`);
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

export function lessonIdFor(tool, action, errorCode, summary) {
  const normalized = clean(summary).toLowerCase().replace(/\s+/g, ' ');
  return 'lesson_' + createHash('sha256').update(JSON.stringify([tool, action || '', errorCode || '', normalized])).digest('hex').slice(0, 12);
}

function publicLesson(item, extras = {}) {
  return {
    id: item.id, summary: item.summary, details: item.details, tool: item.tool, action: item.action,
    errorCode: item.errorCode, tags: item.tags, createdAt: item.createdAt, updatedAt: item.updatedAt,
    seen: item.seen, ...extras,
  };
}

export async function recordLesson(input = {}, options = {}) {
  const summary = clean(input.summary ?? input.title ?? input.text);
  const details = clean(input.details ?? input.solution ?? input.body ?? '', true);
  if (!summary) fail('LESSON_SUMMARY_REQUIRED', 'summary 必须是非空的一句话经验。');
  if (summary.length > MAX_SUMMARY) fail('LESSON_TOO_LONG', `summary 过长（${summary.length} > ${MAX_SUMMARY}）。请压缩成一句可复用的规则。`);
  if (details.length > MAX_DETAILS) fail('LESSON_TOO_LONG', `details 过长（${details.length} > ${MAX_DETAILS}）。请只保留触发条件、根因和做法。`);
  const scope = {
    tool: normalizeTool(input.tool),
    action: normalizeAction(input.action),
    errorCode: normalizeErrorCode(input.errorCode),
  };
  const tags = normalizeLessonTags(input.tags);
  const id = lessonIdFor(scope.tool, scope.action, scope.errorCode, summary);
  const added = await serial(async () => {
    const file = pathOf(options);
    const store = await loadLessons({ file });
    const now = new Date().toISOString();
    const index = store.lessons.findIndex((x) => x.id === id);
    let wasAdded = false;
    let lesson;
    if (index >= 0) {
      const old = store.lessons[index];
      const mergedTags = [...old.tags];
      for (const tag of tags) if (!mergedTags.includes(tag)) mergedTags.push(tag);
      lesson = {
        ...old,
        details: details || old.details,
        tags: mergedTags,
        updatedAt: now,
        seen: old.seen + 1,
      };
      store.lessons[index] = lesson;
    } else {
      if (store.lessons.length >= MAX_LESSONS) fail('LESSON_LIMIT', `本机经验已到上限 ${MAX_LESSONS} 条；请先 easyeda_lesson_list 审阅并用 easyeda_lesson_delete 删除过期条目，或经确认后 easyeda_lesson_clear。`);
      wasAdded = true;
      lesson = { id, ...scope, summary, details, tags, createdAt: now, updatedAt: now, seen: 1 };
      store.lessons.push(lesson);
    }
    await writeStore(store, { file });
    return { wasAdded, lesson, total: store.lessons.length, file };
  });
  return {
    status: added.wasAdded ? 'recorded' : 'updated',
    deduplicated: !added.wasAdded,
    message: added.wasAdded ? '已保存到本机经验库；后续相关工具调用和新会话会自动检索这条经验。' : '相同范围与 summary 的经验已存在，已去重合并标签/详情并递增计数，没有产生重复条目。',
    file: added.file,
    total: added.total,
    lesson: publicLesson(added.lesson),
  };
}

export async function listLessons(filter = {}, options = {}) {
  const loaded = await loadLessons(options);
  const needle = String(filter.query ?? '').trim().toLowerCase();
  const tokens = needle.split(/\s+/).filter(Boolean);
  const tag = filter.tag === undefined || filter.tag === null || String(filter.tag).trim() === '' ? null : String(filter.tag).trim().toLowerCase();
  const wantTool = filter.tool ? String(filter.tool).trim().toLowerCase() : null;
  const wantAction = filter.action ? String(filter.action).trim().toLowerCase() : null;
  const wantError = filter.errorCode ? String(filter.errorCode).trim().toUpperCase() : null;
  let lesssons = loaded.lessons.filter((item) => {
    if (wantTool && item.tool !== wantTool) return false;
    if (wantAction && (item.action || null) !== wantAction) return false;
    if (wantError && (item.errorCode || null) !== wantError) return false;
    if (tag && !item.tags.includes(tag)) return false;
    if (tokens.length) {
      const haystack = [item.summary, item.details, item.tags.join(' '), item.tool, item.action || '', item.errorCode || ''].join('\n').toLowerCase();
      if (!tokens.every((token) => haystack.includes(token))) return false;
    }
    return true;
  });
  const totalAll = loaded.lessons.length;
  lesssons = lesssons.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || a.id.localeCompare(b.id));
  const requestedLimit = Number(filter.limit ?? 50);
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), MAX_LESSONS) : 50;
  const shown = lesssons.slice(0, limit);
  return {
    file: loaded.file,
    version: loaded.version,
    updatedAt: loaded.updatedAt,
    total: totalAll,
    matched: lesssons.length,
    returned: shown.length,
    truncated: lesssons.length > shown.length,
    lessons: shown.map((item) => publicLesson(item)),
  };
}

export async function deleteLesson(id, options = {}) {
  const wanted = String(id ?? '').trim();
  const removed = await serial(async () => {
    const file = pathOf(options);
    const store = await loadLessons({ file });
    const index = store.lessons.findIndex((x) => x.id === wanted);
    if (index < 0) fail('LESSON_NOT_FOUND', `经验库里没有 id=${wanted || '(空)'}。请先 easyeda_lesson_list 查看准确 id。`);
    const [lesson] = store.lessons.splice(index, 1);
    await writeStore(store, { file });
    return { lesson, remaining: store.lessons.length, file };
  });
  return { status: 'deleted', file: removed.file, deleted: publicLesson(removed.lesson), remaining: removed.remaining };
}

export async function clearLessons(options = {}) {
  return await serial(async () => {
    const file = pathOf(options);
    const store = await loadLessons({ file });
    const count = store.lessons.length;
    if (count === 0) return { status: 'noop', deleted: 0, remaining: 0, file };
    const ids = store.lessons.map((x) => x.id);
    store.lessons = [];
    await writeStore(store, { file });
    return { status: 'cleared', deleted: count, remaining: 0, file, removedIds: ids };
  });
}

function termsFromContext(context = {}) {
  const sources = [];
  if (context.queryText) sources.push(String(context.queryText));
  if (context.errorMessage) sources.push(String(context.errorMessage).slice(0, 500));
  if (context.args && typeof context.args === 'object') {
    for (const key of ['query', 'model', 'net', 'lcscId', 'name', 'kind', 'target', 'designator', 'identification', 'summary']) {
      const value = context.args[key];
      if (typeof value === 'string' && value.length <= 120) sources.push(value);
    }
  }
  const found = new Set();
  for (const chunk of sources) {
    const matches = chunk.toLowerCase().match(/[a-z][a-z0-9_]{2,}|[\u4e00-\u9fff]{2,}/g) || [];
    for (const term of matches) {
      if (/^(easyeda|action|error|code|this|the|and|for|with)$/.test(term)) continue;
      found.add(term.slice(0, 48));
      if (found.size >= 24) break;
    }
  }
  return [...found];
}

function matchLesson(item, context) {
  const reasons = [];
  let score = 0;
  const tool = String(context.tool || '').toLowerCase();
  if (item.tool === tool) { score += 4; reasons.push('same_tool'); }
  else if (item.tool !== 'general') { score -= 8; reasons.push('other_tool'); }
  const action = context.action ? String(context.action).toLowerCase() : null;
  if (action && item.action) {
    if (item.action === action) { score += 6; reasons.push('same_action'); }
    else { score -= 3; reasons.push('other_action'); }
  }
  const errorCode = context.errorCode ? String(context.errorCode).toUpperCase() : null;
  if (errorCode && item.errorCode) {
    if (item.errorCode === errorCode) { score += 5; reasons.push('same_error'); }
    else { score -= 2; reasons.push('other_error'); }
  }
  const haystack = [item.summary, item.details, ...item.tags].join('\n').toLowerCase();
  let keywordHits = 0;
  for (const term of termsFromContext(context)) {
    if (term.length < 3 && !/[\u4e00-\u9fff]/.test(term)) continue;
    if (haystack.includes(term)) {
      keywordHits += 1;
      if (keywordHits <= 3) reasons.push(`keyword:${term}`);
    }
  }
  score += Math.min(keywordHits, 3) * 2;
  // Pinned-like recency is only a tie-breaker, never a relevance substitute.
  score += Math.min(item.seen || 1, 5);
  return { score, reasons };
}

/**
 * Retrieve a compact set of genuinely relevant lessons for a tool call/error.
 * Shared tool+action (10+) or the same error plus a tool match (9+) clears the
 * threshold. `general` lessons need matching keywords/errors to surface.
 */
export async function findRelevantLessons(context = {}, options = {}) {
  const loaded = await loadLessons(options);
  const limitRaw = Number(options.limit ?? 3);
  const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 5) : 3;
  const threshold = Number(context.threshold ?? options.threshold ?? 8);
  const scored = [];
  for (const item of loaded.lessons) {
    const match = matchLesson(item, context);
    if (match.score >= threshold) scored.push({ item, ...match });
  }
  scored.sort((a, b) => b.score - a.score || String(b.item.updatedAt || '').localeCompare(String(a.item.updatedAt || '')));
  return scored.slice(0, limit).map(({ item, score, reasons }) => publicLesson(item, { score, reasons }));
}

/** Append at most three relevant stored lessons to a tool description at load time. */
export function injectLessonDescriptions(baseDescription, toolName, options = {}) {
  let loaded;
  try { loaded = loadLessonsSync(options); }
  catch { return baseDescription; }
  const specific = loaded.lessons.filter((item) => item.tool === toolName);
  const general = loaded.lessons.filter((item) => item.tool === 'general' && item.action === null);
  const rows = [...specific.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))), ...general]
    .slice(0, 3);
  if (!rows.length) return baseDescription;
  const summaries = rows.map((item) => `- ${item.action ? `[${item.action}] ` : ''}${item.summary.slice(0, 140)}`).join('\n');
  return `${baseDescription}\n\n【本机经验库自动注入（历史经验，可能是旧环境；请结合当前实况核对）】\n${summaries}\n完整内容可在调用的 relevant_lessons 中查看；easyeda_lesson_list 可筛选。`;
}

export function lessonRecordingHint(context = {}) {
  const parts = [];
  if (context.tool && context.tool !== 'general') parts.push(`tool:${JSON.stringify(context.tool)}`);
  if (context.action) parts.push(`action:${JSON.stringify(String(context.action).toLowerCase())}`);
  if (context.errorCode) parts.push(`errorCode:${JSON.stringify(String(context.errorCode).toUpperCase())}`);
  parts.push('summary:"用一句话写通用教训"', 'details:"触发条件、根因、下次怎么做"', 'tags:["关键词"]');
  return `\n[经验记录提示] 若这次失败包含可复用的教训，请在查清原因后调用 easyeda_lesson_record({${parts.join(', ')}}) 保存到本机经验库；只写通用规则，不要把工程名、文件路径、会话 ID 或私密内容写进去。`;
}

export { EasyEdaError };
