import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EasyEdaError, fail } from './errors.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CACHE = path.resolve(process.env.DSH_EASYEDA_CACHE_DIR || path.join(ROOT, 'cache'));
export const RPC_DIR = path.join(CACHE, 'rpc');
export const DATASHEET_DIR = path.join(CACHE, 'datasheets');
export const EXPORT_DIR = path.join(CACHE, 'exports');
export const CLI_EXE = process.env.LCEDA_CLI_PATH || 'lceda-pro';

function executableMissing(message) {
  return new EasyEdaError(
    'CLI_NOT_FOUND',
    '找不到嘉立创EDA专业版内置命令行 lceda-pro。请确认是 4.1.128 客户端，并让 lceda-pro.exe 位于 PATH，或设置 LCEDA_CLI_PATH。原始错误：' + message,
  );
}

/**
 * Run a bootstrapping CLI command (doctor/session/activate), never editor code.
 * The CLI prints one JSON envelope. We intentionally do not use a shell.
 */
export function runCli(args, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    let child;
    try {
      child = spawn(CLI_EXE, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
    } catch (error) {
      resolve({ ok: false, transport: true, error: { code: error?.code || 'SPAWN_FAILED', message: String(error?.message || error) }, stdout, stderr });
      return;
    }
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* best effort */ }
      finish({ ok: false, transport: true, error: { code: 'CLI_TIMEOUT', message: `lceda-pro 超过 ${timeoutMs} ms 未返回` }, stdout, stderr });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      if (error?.code === 'ENOENT') finish({ ok: false, transport: true, missing: true, error: { code: 'CLI_NOT_FOUND', message: String(error.message) }, stdout, stderr });
      else finish({ ok: false, transport: true, error: { code: error?.code || 'SPAWN_ERROR', message: String(error?.message || error) }, stdout, stderr });
    });
    child.on('close', (exitCode) => {
      const text = stdout.trim();
      if (!text) {
        finish({ ok: false, transport: true, error: { code: exitCode === 0 ? 'EMPTY_RESPONSE' : 'CLI_EXIT', message: `lceda-pro 退出码 ${exitCode}${stderr.trim() ? '：' + stderr.trim().slice(0, 1200) : ''}` }, stdout, stderr });
        return;
      }
      let parsed;
      try { parsed = JSON.parse(text); }
      catch {
        // Some CLI informational commands emit plain text; caller decides whether that is valid.
        parsed = null;
      }
      if (parsed && typeof parsed === 'object') finish(parsed);
      else finish({ ok: exitCode === 0, text, rawExitCode: exitCode, stdout, stderr });
    });
  });
}

export async function cliJson(args, options = {}) {
  const result = await runCli(args, options);
  if (result.missing) throw executableMissing(result.error?.message);
  return result;
}

export async function doctor() {
  let raw;
  try { raw = await cliJson(['doctor'], { timeoutMs: 12000 }); }
  catch (error) { return { connected: false, cliFound: false, error: String(error.message || error) }; }
  if (raw?.ok !== true) {
    return { connected: false, cliFound: !raw?.missing, error: raw?.error?.message || 'lceda-pro doctor 未返回 ok', raw };
  }
  return { ...raw.value, cliFound: true, rawOk: true };
}

export async function listSessions() {
  const raw = await cliJson(['session', 'list'], { timeoutMs: 12000 });
  if (raw?.ok !== true) fail('SESSION_LIST_FAILED', raw?.error?.message || '无法读取 lceda-pro 会话列表', raw);
  if (!Array.isArray(raw.value)) fail('SESSION_LIST_INVALID', 'lceda-pro session list 返回格式不符', raw);
  return raw.value.map((s) => ({
    sessionId: s.sessionId, renderId: s.renderId, status: s.status, headless: s.headless === true,
    origin: s.origin ?? null, path: s.path ?? null, title: s.title ?? null,
  }));
}

/**
 * Run a fixed, plugin-authored async function body in the selected visible EDA renderer.
 * The source is passed as a file to avoid Windows command-line length limits.
 */
export async function invokeEda(sessionId, source, { timeoutMs = 45000, label = 'rpc' } = {}) {
  if (!sessionId || typeof sessionId !== 'string') fail('SESSION_REQUIRED', '缺少 EDA 会话 ID');
  await fs.mkdir(RPC_DIR, { recursive: true });
  const safeLabel = String(label).replace(/[^a-z0-9_-]/gi, '_').slice(0, 40) || 'rpc';
  const file = path.join(RPC_DIR, `${safeLabel}-${Date.now()}-${randomUUID().slice(0, 8)}.js`);
  await fs.writeFile(file, source, 'utf8');
  let raw;
  try {
    raw = await runCli(['invoke', '--session', sessionId, '--timeout', String(timeoutMs), '--code-file', file], { timeoutMs: timeoutMs + 15000 });
  } catch (error) {
    throw error;
  }
  if (raw?.missing) throw executableMissing(raw.error?.message);
  if (raw?.ok !== true) {
    // Preserve failed source alongside the evidence, never hide the actual CLI/EDA error.
    const failedCopy = path.join(RPC_DIR, `failed-${safeLabel}-${Date.now()}.js`);
    try { await fs.rename(file, failedCopy); } catch { /* best effort */ }
    const err = raw?.error || { code: raw?.code || 'CLI_INVOKE_FAILED', message: raw?.message || 'lceda-pro invoke 失败' };
    fail(err.code || 'EDA_INVOKE_FAILED', err.message || '嘉立创EDA执行固定动作失败', { cause: err.cause, sessionId, sourceFile: failedCopy });
  }
  try { await fs.unlink(file); } catch { /* best effort */ }
  return raw.value;
}
