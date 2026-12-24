import { randomBytes } from 'node:crypto';
import { doctor, listSessions } from './cli.js';
import { fail } from './errors.js';

let preferredSessionId = null;
const plans = new Map();
const PLAN_TTL_MS = 30 * 60 * 1000;

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

export function setPreferredSession(sessionId) { preferredSessionId = sessionId; }
export function getPreferredSession() { return preferredSessionId; }
export function resetState() { preferredSessionId = null; plans.clear(); }
export { canonical };

/**
 * Resolve only a live, visible editor. A caller-supplied ID is strict; otherwise use
 * explicit choice, then the sole live visible window. Never guesses among several.
 */
export async function resolveSession(requested) {
  let sessions;
  try { sessions = await listSessions(); }
  catch (error) {
    const d = await doctor();
    if (!d.connected) {
      fail('EDA_NOT_CONNECTED', 'lceda-pro 未连接到已打开的嘉立创EDA专业版。请先启动/打开 V4.1.128 客户端并确认工程窗口可见；本插件不会用 headless 或文件方式替代。' + (d.error ? ' 详情：' + d.error : ''));
    }
    throw error;
  }
  const visibleAlive = sessions.filter((s) => s.status === 'alive' && !s.headless);
  let chosen;
  if (requested) {
    chosen = sessions.find((s) => s.sessionId === requested);
    if (!chosen) fail('SESSION_NOT_FOUND', `没有会话 ${requested}。请用 easyeda_connection(action:"sessions") 查看。`);
    if (chosen.status !== 'alive') fail('SESSION_CLOSED', `会话 ${requested} 当前状态为 ${chosen.status}，不会自动重启或切换其他窗口。`);
    if (chosen.headless) fail('HEADLESS_NOT_ALLOWED', '该会话是 headless；本插件只操作用户可见的桌面编辑器窗口。');
    return chosen;
  }
  if (preferredSessionId) {
    chosen = visibleAlive.find((s) => s.sessionId === preferredSessionId);
    if (chosen) return chosen;
    preferredSessionId = null;
  }
  if (visibleAlive.length === 1) return visibleAlive[0];
  if (visibleAlive.length === 0) fail('NO_VISIBLE_SESSION', 'lceda-pro 已连接，但没有可见的编辑会话。请先在嘉立创EDA专业版中打开工程并保持窗口可见。');
  fail('SESSION_AMBIGUOUS', '有多个可见 EDA 会话；请先调用 easyeda_connection(action:"use", sessionId:"…") 指定目标，或在每次调用传 sessionId。当前候选：' + visibleAlive.map((s) => `${s.sessionId}（${s.title || '无标题'}）`).join('；'));
}

export function issuePlan(tool, key, payload) {
  const now = Date.now();
  for (const [k, v] of plans) if (v.expiresAt <= now) plans.delete(k);
  const token = 'eplan_' + randomBytes(12).toString('hex');
  const expiresAt = now + PLAN_TTL_MS;
  plans.set(token, { tool, key, payload, expiresAt });
  return { token, expiresAt: new Date(expiresAt).toISOString() };
}

export function peekPlan(token, tool, key) {
  const rec = plans.get(token);
  if (!rec) fail('PLAN_NOT_FOUND', 'planToken 不存在或已使用。请不带 planToken 重新调用以取得新的变更清单。');
  if (rec.expiresAt <= Date.now()) { plans.delete(token); fail('PLAN_EXPIRED', '计划已过期，请重新预览变更清单。'); }
  if (rec.tool !== tool || rec.key !== key) fail('PLAN_MISMATCH', 'planToken 与当前工具/动作/参数/会话不一致；请用完全相同的参数申请新计划。');
  return rec;
}

export function consumePlan(token) { plans.delete(token); }

/** Strip only control fields; canonical arguments must match between preview and apply. */
export function planKey(tool, action, sessionId, args) {
  const rest = {};
  for (const k of Object.keys(args)) {
    if (k !== 'planToken' && k !== 'sessionId' && args[k] !== undefined) rest[k] = args[k];
  }
  return canonical({ tool, action, sessionId, args: rest });
}

export async function confirmOrPreview({ tool, action, args, sessionId, build }) {
  const token = args.planToken;
  const key = planKey(tool, action, sessionId.sessionId, args);
  if (token) {
    const rec = peekPlan(token, tool, key);
    consumePlan(token);
    return { commit: true, payload: rec.payload, key };
  }
  const plan = await build();
  const { token: issued, expiresAt } = issuePlan(tool, key, plan.payload);
  return {
    commit: false,
    response: {
      status: 'pending_confirmation',
      summary: '仅生成了变更清单，尚未修改 EDA。请先把 changes 给用户看并取得明确确认，再用相同参数加 planToken 再调用本工具。',
      tool, action, sessionId: sessionId.sessionId, planToken: issued, expiresAt,
      warnings: plan.warnings || [],
      changes: plan.changes,
    },
  };
}
