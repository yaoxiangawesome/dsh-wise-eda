import fs from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATASHEET_DIR, ROOT, invokeEda } from './cli.js';
import { fail } from './errors.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-wise-eda/0.2.0';

export function normalizeLcsc(value) {
  const code = String(value ?? '').trim().toUpperCase();
  if (!/^C\d{1,12}$/.test(code)) fail('INVALID_LCSC_ID', '立创商城编号格式应为 C 后跟数字，例如 C25804。');
  return code;
}

async function fetchChecked(url, options = {}, { timeoutMs = 30000 } = {}) {
  let res;
  try {
    res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow', headers: { 'user-agent': UA, ...(options.headers || {}) } });
  } catch (error) {
    fail('NETWORK_ERROR', `请求 ${url} 失败：${error.message}`);
  }
  if (!res.ok) fail('HTTP_ERROR', `请求 ${url} 返回 HTTP ${res.status}`);
  return res;
}

export function normalizeLcscProduct(raw) {
  return {
    source: 'LCSC product detail JSON',
    sourceUrl: `https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=${raw.productCode}`,
    fetchedAt: new Date().toISOString(),
    lcscId: raw.productCode,
    model: raw.productModel,
    brand: raw.brandNameEn ?? raw.brandName ?? null,
    description: raw.productIntroEn ?? raw.productDescEn ?? null,
    descriptionEn: raw.productDescEn ?? null,
    descriptionZh: raw.productDescZh ?? null,
    package: raw.encapStandard ?? null,
    unit: raw.productUnit ?? null,
    minPurchase: raw.minBuyNumber ?? null,
    stock: raw.stockNumber ?? null,
    datasheetUrl: raw.pdfUrl ?? null,
    productUrl: `https://www.lcsc.com/product-detail/${raw.productCode}.html`,
    parameters: (raw.paramVOList || []).map((p) => ({
      name: p.paramName ?? null, nameEn: p.paramNameEn ?? null,
      value: p.paramValue ?? null, valueEn: p.paramValueEn ?? null,
      main: p.isMain === true,
    })),
  };
}

export async function fetchLcscInfo(lcscId) {
  const code = normalizeLcsc(lcscId);
  const url = `https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=${code}`;
  const res = await fetchChecked(url, { headers: { accept: 'application/json' } });
  let data;
  try { data = await res.json(); } catch { fail('LCSC_BAD_RESPONSE', '立创商城返回的不是 JSON。'); }
  if (!data || Number(data.code) !== 200 || !data.result) {
    fail('LCSC_NOT_FOUND', `立创商城没有返回 ${code} 的有效详情（code=${data?.code ?? 'unknown'}，msg=${data?.msg ?? ''}）。`);
  }
  return normalizeLcscProduct(data.result);
}

function slimCandidate(d) {
  const p = d.otherProperty || {};
  return {
    deviceUuid: d.uuid,
    libraryUuid: d.libraryUuid ?? null,
    name: d.name ?? null,
    model: d.manufacturerId ?? p['Manufacturer Part'] ?? d.model ?? null,
    manufacturer: d.manufacturer ?? p.Manufacturer ?? null,
    supplierId: d.supplierId ?? p['Supplier Part'] ?? null,
    footprintName: d.footprintName ?? (d.footprint?.name || null) ?? p['Supplier Footprint'] ?? null,
    footprintUuid: d.footprintUuid ?? d.footprint?.uuid ?? null,
    description: d.description ?? null,
    designatorHint: p.Designator ?? null,
    attributes: d.otherProperty ?? null,
  };
}

function exactDevice(d, query) {
  const q = String(query).trim().toLowerCase();
  const fields = [d.name, d.manufacturerId, d.model, d.supplierId].filter(Boolean).map((x) => String(x).trim().toLowerCase());
  return fields.includes(q);
}

/** Search EDA's own library; mark exact model/C matches but never auto-substitute near hits. */
export async function searchParts(sessionId, { query, lcscId, limit = 8 }) {
  const max = Math.max(1, Math.min(30, Number(limit) || 8));
  if (lcscId) {
    const code = normalizeLcsc(lcscId);
    const result = await invokeEda(sessionId, `
const x = await eda.lib_Device.getByLcscIds(${JSON.stringify(code)});
return x;
`, { label: 'library_lcsc', timeoutMs: 30000 });
    const list = Array.isArray(result) ? result : (result ? [result] : []);
    if (list.length === 0) return { mode: 'lcscId', query: code, exactMatches: [], candidates: [], note: 'EDA 库未找到该精确编号；不会用近似型号替代。' };
    const candidates = list.map(slimCandidate);
    return { mode: 'lcscId', query: code, exactMatches: candidates.filter((c) => c.supplierId === code), candidates, exactCount: candidates.filter((c) => c.supplierId === code).length };
  }
  const keyword = String(query ?? '').trim();
  if (!keyword) fail('QUERY_REQUIRED', '请提供 query（型号关键词）或 lcscId（如 C25804）。');
  const raw = await invokeEda(sessionId, `
const a = await eda.lib_Device.search(${JSON.stringify(keyword)}, undefined, undefined, undefined, ${max}, 1);
return Array.isArray(a) ? a : [];
`, { label: 'library_search', timeoutMs: 30000 });
  const candidates = raw.map(slimCandidate);
  return {
    mode: 'keyword', query: keyword, candidates,
    exactMatches: candidates.filter((c) => exactDevice(c, keyword)),
    note: candidates.length === 0 ? '没有结果；不会用近似件替代。' : 'candidates 是 EDA 库返回的原始搜索候选，不等于 exactMatches。放器件时请显式选择确切的 C 编号或精确器件引用。',
  };
}

export async function resolvePart(sessionId, args) {
  if (args.lcscId) {
    const code = normalizeLcsc(args.lcscId);
    const raw = await invokeEda(sessionId, `
const d = await eda.lib_Device.getByLcscIds(${JSON.stringify(code)});
if (!d) return null;
return { device: d, supplierId: d.supplierId ?? null, name: d.name ?? null };
`, { label: 'part_resolve', timeoutMs: 30000 });
    if (!raw?.device) fail('PART_NOT_FOUND', `EDA 库中没有精确的 ${code}，已停止；不会选近似件。`);
    const cand = slimCandidate(raw.device);
    if (String(cand.supplierId ?? '').toUpperCase() !== code) fail('PART_IDENTITY_MISMATCH', `库返回的 supplierId=${cand.supplierId ?? '(缺失)'} 与请求 ${code} 不符，已停止。`);
    return { how: 'lcscId', lcscId: code, deviceRef: { uuid: raw.device.uuid, libraryUuid: raw.device.libraryUuid ?? null }, candidate: cand };
  }
  if (args.deviceUuid) {
    const uuid = String(args.deviceUuid);
    const libraryUuid = args.libraryUuid ? String(args.libraryUuid) : undefined;
    const raw = await invokeEda(sessionId, `
const d = await eda.lib_Device.get(${JSON.stringify(uuid)}, ${JSON.stringify(libraryUuid)});
return d ?? null;
`, { label: 'part_resolve', timeoutMs: 30000 });
    if (!raw) fail('PART_NOT_FOUND', 'EDA 库中找不到给定 deviceUuid 的器件。');
    return { how: 'deviceUuid', deviceRef: { uuid: raw.uuid, libraryUuid: raw.libraryUuid ?? null }, candidate: slimCandidate(raw) };
  }
  fail('PART_REFERENCE_REQUIRED', '请提供精确的 lcscId（如 C25804），或 deviceUuid + libraryUuid。不要只给模糊关键词来放器件。');
}

export function pdfCachePath(code) {
  return path.join(DATASHEET_DIR, `${normalizeLcsc(code)}.pdf`);
}
export function metaCachePath(code) {
  return path.join(DATASHEET_DIR, `${normalizeLcsc(code)}.meta.json`);
}

export async function ensureDatasheetPdf(lcscId) {
  const info = await fetchLcscInfo(lcscId);
  if (!info.datasheetUrl) fail('DATASHEET_URL_MISSING', `立创商城 ${info.lcscId} 详情页没有提供 pdfUrl，停止；不会拼造数据手册。`);
  await fs.mkdir(DATASHEET_DIR, { recursive: true });
  const pdfPath = pdfCachePath(info.lcscId);
  let cached = false;
  try {
    const head = await fs.readFile(pdfPath);
    if (head.subarray(0, 5).toString('ascii') === '%PDF-' && head.length > 100) cached = true;
  } catch { /* not cached */ }
  if (!cached) {
    const res = await fetchChecked(info.datasheetUrl, { headers: { accept: 'application/pdf,*/*' } }, { timeoutMs: 90000 });
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') fail('DATASHEET_NOT_PDF', '下载内容不是有效 PDF，未写入缓存。');
    const tmp = pdfPath + '.download';
    await fs.writeFile(tmp, buffer);
    await fs.rename(tmp, pdfPath);
  }
  await fs.writeFile(metaCachePath(info.lcscId), JSON.stringify(info, null, 2), 'utf8');
  const stat = await fs.stat(pdfPath);
  return { info, pdfPath, bytes: stat.size, cached };
}

const PYTHON_ENV_KEYS = ['DSH_WISE_EDA_PYTHON', 'DSH_EASYEDA_PYTHON', 'DSH_PYTHON'];
const PYTHON_PROBE = 'import importlib.util,sys; print("PY_WISE_EDA|%d|%d|%s" % (sys.version_info[0], 1 if importlib.util.find_spec("pypdf") is not None else 0, sys.executable))';

function unquote(value) {
  return String(value ?? '').trim().replace(/^"(.*)"$/, '$1').trim();
}

/**
 * Build the interpreter search order without assuming a user name or install path:
 * explicit environment variable, DSH's bundled runtime, PATH `python`, then `py -3`.
 */
export function buildPythonCandidates({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  exists = existsSync,
  readdir = readdirSync,
} = {}) {
  const candidates = [];
  const seen = new Set();
  const add = (command, args, source) => {
    const executable = unquote(command);
    if (!executable) return;
    const keyCommand = platform === 'win32' ? executable.toLowerCase() : executable;
    const key = `${keyCommand}\u0000${args.join('\u0000')}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({
      command: executable,
      args: [...args],
      source,
      label: [executable, ...args].join(' '),
    });
  };

  for (const key of PYTHON_ENV_KEYS) {
    if (typeof env[key] === 'string' && env[key].trim()) add(env[key], [], `env:${key}`);
  }

  const configuredHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim();
  const profileHome = typeof env.DSH_PROFILE_DIR === 'string' && env.DSH_PROFILE_DIR.trim()
    ? path.resolve(env.DSH_PROFILE_DIR, '..', '..') : '';
  const dshHome = configuredHome ? path.resolve(env.DSH_HOME) : (profileHome || path.join(home, '.dsh'));
  const runtimesRoot = path.join(dshHome, 'dsh-runtimes');
  const runtimeNames = ['dsh-primary-runtime'];
  try {
    const extra = readdir(runtimesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'dsh-primary-runtime')
      .map((entry) => entry.name)
      .sort();
    runtimeNames.push(...extra);
  } catch { /* DSH_HOME may not have runtimes on non-DSH machines */ }
  const runtimeRelative = platform === 'win32'
    ? ['dependencies', 'python', 'python.exe']
    : ['dependencies', 'python', 'bin', 'python3'];
  for (const runtimeName of runtimeNames) {
    const executable = path.join(runtimesRoot, runtimeName, ...runtimeRelative);
    try {
      if (exists(executable)) add(executable, [], 'dsh-runtime');
    } catch { /* a broken runtime path must not stop later candidates */ }
  }

  add('python', [], 'path-python');
  add('py', ['-3'], 'py-launcher');
  return candidates;
}

function probePython(candidate, { env = process.env, spawnImpl = spawn, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(candidate.command, [...candidate.args, '-c', PYTHON_PROBE], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
    } catch (error) {
      resolve({ ok: false, reason: String(error?.message || error).slice(0, 300) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* best effort */ }
      finish({ ok: false, reason: '探测超时' });
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      finish({ ok: false, reason: error?.code === 'ENOENT' ? '未找到可执行文件' : String(error?.message || error).slice(0, 300) });
    });
    child.on('close', (code) => {
      const line = stdout.split(/\r?\n/).reverse().find((item) => item.startsWith('PY_WISE_EDA|'));
      if (code === 0 && line) {
        const [, major, hasPypdf, ...executable] = line.split('|');
        if (major === '3') {
          finish({ ok: true, hasPypdf: hasPypdf === '1', executable: executable.join('|') || candidate.command });
        } else {
          finish({ ok: false, reason: `Python ${major}（需要 Python 3）` });
        }
      } else {
        finish({ ok: false, reason: (stderr.trim() || `退出码 ${code}`).slice(0, 300) });
      }
    });
  });
}

export async function findPython({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  exists = existsSync,
  readdir = readdirSync,
  spawnImpl = spawn,
  timeoutMs = 5000,
} = {}) {
  const candidates = buildPythonCandidates({ env, platform, home, exists, readdir });
  const tried = [];
  let withoutPypdf = null;
  for (const candidate of candidates) {
    const result = await probePython(candidate, { env, spawnImpl, timeoutMs });
    tried.push(`- ${candidate.label}（${candidate.source}）：${result.ok ? (result.hasPypdf ? '可用' : '缺少 pypdf') : result.reason}`);
    if (result.ok && result.hasPypdf) {
      return { ...candidate, executable: result.executable, hasPypdf: true };
    }
    if (result.ok && !withoutPypdf) withoutPypdf = { ...candidate, ...result };
  }
  const details = tried.length ? `\n已依次尝试：\n${tried.join('\n')}` : '';
  if (withoutPypdf) {
    fail(
      'PYTHON_DEPENDENCY_MISSING',
      `找到 Python（${withoutPypdf.label}），但缺少数据手册解析所需的 pypdf。请在该 Python 环境安装 pypdf，或把带 pypdf 的解释器路径设为环境变量 DSH_WISE_EDA_PYTHON。${details}`,
    );
  }
  fail(
    'PYTHON_NOT_FOUND',
    `找不到可用于数据手册搜索的 Python 3（需要 pypdf）。请安装 Python 3 和 pypdf，或把解释器可执行文件路径设为环境变量 DSH_WISE_EDA_PYTHON。查找顺序：环境变量、DSH 运行时、PATH 上的 python、py -3。${details}`,
  );
}

async function runPython(scriptPath, args, timeoutMs = 120000) {
  const python = await findPython();
  return new Promise((resolve, reject) => {
    const child = spawn(python.command, [...python.args, scriptPath, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } });
    let out = '', err = '', done = false;
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ error: { code: 'PDF_TIMEOUT', message: 'PDF 本地解析超时' } }); }, timeoutMs);
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; }); child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => finish({ error: { code: e.code === 'ENOENT' ? 'PYTHON_NOT_FOUND' : 'PYTHON_SPAWN', message: String(e.message) } }));
    child.on('close', (code) => {
      if (done) return;
      if (code !== 0) finish({ error: { code: 'PDF_PARSE_FAILED', message: 'PDF 解析脚本失败：' + (err.trim() || `exit ${code}`).slice(0, 1500) } });
      else {
        try { finish({ value: JSON.parse(out) }); } catch { finish({ error: { code: 'PDF_BAD_OUTPUT', message: 'PDF 解析输出不是 JSON：' + out.slice(0, 600) } }); }
      }
    });
  }).then((r) => { if (r.error) fail(r.error.code, r.error.message); return r.value; });
}

export async function searchDatasheet(lcscId, { query, maxResults = 12, context = 160 } = {}) {
  const keyword = String(query ?? '').trim();
  if (!keyword) fail('PDF_QUERY_REQUIRED', '请提供 query，用于在缓存的 PDF 原文中检索。');
  const { info, pdfPath, bytes, cached } = await ensureDatasheetPdf(lcscId);
  const result = await runPython(path.join(ROOT, 'scripts', 'pdf_search.py'), [pdfPath, keyword, '--max-results', String(Math.max(1, Math.min(50, Number(maxResults) || 12))), '--context', String(Math.max(20, Math.min(500, Number(context) || 160)))]);
  return { source: 'PDF extracted text', lcscId: info.lcscId, model: info.model, pdfPath, pdfBytes: bytes, cached, query: keyword, ...result };
}
