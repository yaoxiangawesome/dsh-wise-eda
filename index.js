/**
 * Wise EDA (dsh-wise-eda) — fixed, validated tools over EasyEDA Pro's built-in local lceda-pro bridge.
 * No arbitrary JavaScript tool is exposed. Every mutation is previewed and requires planToken.
 */
import { defineTool } from './lib/define-tool.js';
import { doctor, listSessions } from './lib/cli.js';
import { readActive } from './lib/read.js';
import { setPreferredSession, getPreferredSession, resolveSession, confirmOrPreview } from './lib/state.js';
import { fetchLcscInfo, searchParts, ensureDatasheetPdf, searchDatasheet } from './lib/lcsc.js';
import { schematicEdit, schematicVerify } from './lib/schematic.js';
import { pcbEdit, pcbVerify } from './lib/pcb.js';
import { fail } from './lib/errors.js';
import {
  recordLesson, listLessons, deleteLesson, clearLessons, findRelevantLessons,
  injectLessonDescriptions, lessonRecordingHint,
} from './lib/lessons.js';

export const name = 'dsh-wise-eda';
export const inject = ['tools'];

const sessionParam = { type: 'string', description: '可选：lceda-pro sessionId。不传时使用 easyeda_connection use 选定的会话；只有一个可见会话时自动使用；多个时不猜测。' };
const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
};
const defaultAction = {
  easyeda_connection: 'doctor',
  easyeda_read: 'read',
  easyeda_part_search: 'search',
  easyeda_part_info: 'info',
  easyeda_datasheet: 'search',
};
function actionOf(toolName, args) {
  return args?.action ?? defaultAction[toolName] ?? null;
}
function renderLessonMatches(rows) {
  return rows.map(({ score, reasons, ...lesson }) => ({ ...lesson, relevance: { score, reasons } }));
}
function attachRelevantLessons(value, rows) {
  const block = {
    source: '本机经验库（local lessons v1，历史经验，请结合当前 EDA 实况核对）',
    count: rows.length,
    lessons: renderLessonMatches(rows),
  };
  if (value && typeof value === 'object' && !Array.isArray(value)) return { ...value, relevant_lessons: block };
  return { result: value, relevant_lessons: block };
}

function wrap(toolName, fn, { lessonTool = false } = {}) {
  return async (args = {}, exec) => {
    const action = actionOf(toolName, args);
    try {
      const value = await fn(args, exec);
      if (lessonTool) return JSON.stringify(value, null, 2);
      try {
        const rows = await findRelevantLessons({ tool: toolName, action, args }, { limit: 3 });
        return JSON.stringify(rows.length ? attachRelevantLessons(value, rows) : value, null, 2);
      } catch (lessonError) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          return JSON.stringify({ ...value, lesson_store_warning: `本机经验库读取失败：${lessonError?.message || String(lessonError)}` }, null, 2);
        }
        return JSON.stringify(value, null, 2);
      }
    }
    catch (e) {
      let msg = e instanceof Error ? e.message : String(e);
      const code = typeof e?.code === 'string' && e.code ? e.code : 'EASYEDA_ERROR';
      if (e?.code) msg = `[${e.code}] ${msg}`;
      if (e?.detail !== undefined) msg += '\n' + JSON.stringify(e.detail).slice(0, 2400);
      if (!lessonTool) {
        let rows = [];
        let storeProblem = null;
        try { rows = await findRelevantLessons({ tool: toolName, action, errorCode: code, args, errorMessage: msg }, { limit: 3 }); }
        catch (lessonError) { storeProblem = lessonError?.message || String(lessonError); }
        if (rows.length) {
          msg += '\n【本机经验库自动检索：同类历史经验，可能是旧环境，请核对后采用】\n' + JSON.stringify(renderLessonMatches(rows), null, 2);
        }
        if (storeProblem) msg += `\n[经验库读取失败] ${storeProblem}`;
        msg += lessonRecordingHint({ tool: toolName, action, errorCode: code });
      }
      throw new Error(msg);
    }
  };
}
function sessionOf(args) { return resolveSession(args.sessionId); }
function slimSession(s) {
  return { sessionId: s.sessionId, renderId: s.renderId, status: s.status, headless: s.headless, origin: s.origin, path: s.path, title: s.title, visibleEditor: s.status === 'alive' && !s.headless };
}

export function apply(ctx) {
  ctx.effect(() => {
    const register = (definition) => ctx.tools.register({
      ...definition,
      description: injectLessonDescriptions(definition.description, definition.name),
    });
    register(defineTool({
      name: 'easyeda_connection',
      description: '检查 lceda-pro 与嘉立创EDA专业版桌面客户端的连接、列出全部编辑器会话/窗口、指定要操作的可见窗口，或读取当前项目和文档。不会启动 headless，也不会操作文件工程。',
      parameters: {
        action: { type: 'string', enum: ['doctor', 'sessions', 'use', 'current'], description: 'doctor=诊断（默认）；sessions=列窗口/会话；use=指定可见会话；current=当前项目/文档。' },
        sessionId: { type: 'string', description: 'action=use 时必填；current 时可选。' },
      },
      output: textOutput,
      timeoutMs: 30000,
      execute: wrap('easyeda_connection', async (args) => {
        const action = args.action || 'doctor';
        if (action === 'doctor') {
          const d = await doctor();
          let sessions = null, listError = null;
          try { sessions = (await listSessions()).map(slimSession); } catch (e) { listError = e?.message || String(e); }
          return { connected: d.connected === true, doctor: d, sessions, visibleAlive: sessions ? sessions.filter((s) => s.visibleEditor) : null, preferredSessionId: getPreferredSession(), listError, note: '本插件只使用客户端内置 lceda-pro 与用户可见编辑器会话；不调用 WS 扩展、不启动 headless、不读写工程文件。' };
        }
        if (action === 'sessions') {
          const sessions = (await listSessions()).map(slimSession);
          return { sessions, visibleAlive: sessions.filter((s) => s.visibleEditor), preferredSessionId: getPreferredSession() };
        }
        if (action === 'use') {
          if (!args.sessionId) throw Object.assign(new Error('use 需要 sessionId'), { code: 'SESSION_ID_REQUIRED' });
          const sessions = (await listSessions()).map(slimSession);
          const s = sessions.find((x) => x.sessionId === args.sessionId);
          if (!s) throw Object.assign(new Error('找不到该会话。'), { code: 'SESSION_NOT_FOUND' });
          if (!s.visibleEditor) throw Object.assign(new Error('该会话不是存活、非 headless、可见的编辑器窗口，不能指定。'), { code: 'SESSION_NOT_VISIBLE' });
          setPreferredSession(s.sessionId);
          return { selected: s, message: '已指定此可见 EDA 会话；后续工具省略 sessionId 时将使用它。' };
        }
        if (action === 'current') {
          const s = await sessionOf(args);
          const snap = await readActive(s.sessionId, { maxItems: 5 });
          return { session: slimSession(s), project: snap.project, document: snap.document, counts: snap.counts };
        }
        throw Object.assign(new Error('未知 connection action。'), { code: 'UNKNOWN_ACTION' });
      }),
    }));

    register(defineTool({
      name: 'easyeda_read',
      description: '实时读取当前激活的原理图/PCB：只读不修改。返回工程、文档、器件(位号/型号/值/封装/坐标/焊盘或引脚)、网络、导线/走线、过孔、铺铜、板框。若正在看原理图而想读 PCB，请先在 EDA 里切到 PCB 标签。',
      parameters: {
        sessionId: sessionParam,
        maxItems: { type: 'integer', description: '每类最多返回多少条，1..1000，默认 100；truncated 会提示截断。' },
      },
      output: textOutput,
      timeoutMs: 45000,
      execute: wrap('easyeda_read', async (args) => {
        const s = await sessionOf(args);
        return { session: slimSession(s), ...(await readActive(s.sessionId, { maxItems: args.maxItems ?? 100 })) };
      }),
    }));

    register(defineTool({
      name: 'easyeda_part_search',
      description: '在 EDA 器件库按型号/关键词搜索，或用立创商城 C 编号精确查 EDA 库器件；可选 includeLcsc=true 同时查立创商城详情参数。结果保留来源，候选不等于精确匹配，不自动替用近似件。',
      parameters: {
        sessionId: sessionParam,
        query: { type: 'string', description: '型号/关键词，例如 0603WAF1002T5E。' },
        lcscId: { type: 'string', description: '立创商城编号，例如 C25804；只接受精确编号。' },
        limit: { type: 'integer', description: '关键词搜索数量上限 1..30，默认 8。' },
        includeLcsc: { type: 'boolean', description: '对精确 C 编号（或唯一的精确型号匹配）同时取立创商城参数。' },
      },
      output: textOutput,
      timeoutMs: 60000,
      execute: wrap('easyeda_part_search', async (args) => {
        const s = await sessionOf(args);
        const result = await searchParts(s.sessionId, args);
        let lcscInfo = null, lcscError = null;
        const tryCode = args.includeLcsc ? (args.lcscId ? args.lcscId : (result.exactMatches?.length === 1 && result.exactMatches[0].supplierId ? result.exactMatches[0].supplierId : null)) : null;
        if (tryCode) { try { lcscInfo = await fetchLcscInfo(tryCode); } catch (e) { lcscError = e?.message || String(e); } }
        return { session: slimSession(s), ...result, lcscInfo, lcscError };
      }),
    }));

    register(defineTool({
      name: 'easyeda_part_info',
      description: '查立创商城真实详情参数：可按精确 C 编号，或先用 EDA 库按完整型号精确匹配再取对应 C 编号；返回来源 URL 与字段，不凭记忆补全。',
      parameters: {
        sessionId: sessionParam,
        lcscId: { type: 'string', description: '立创商城编号 C...（优先）。' },
        model: { type: 'string', description: '完整型号；只在 EDA 库精确匹配到唯一带 C 编号的器件时查询，不用近似型号。' },
      },
      output: textOutput,
      timeoutMs: 60000,
      execute: wrap('easyeda_part_info', async (args) => {
        if (args.lcscId) return { queriedBy: 'lcscId', ...(await fetchLcscInfo(args.lcscId)) };
        const model = String(args.model ?? '').trim();
        if (!model) throw Object.assign(new Error('请给 lcscId 或 model。'), { code: 'QUERY_REQUIRED' });
        const s = await sessionOf(args);
        const r = await searchParts(s.sessionId, { query: model, limit: 20 });
        const codes = [...new Set((r.exactMatches || []).map((x) => x.supplierId).filter(Boolean))];
        if (codes.length === 0) throw Object.assign(new Error('EDA 库没有精确匹配的带 C 编号器件；不会用近似型号。请提供精确 lcscId。'), { code: 'LCSC_NOT_FOUND' });
        if (codes.length > 1) return { queriedBy: 'model', ambiguousExactMatches: r.exactMatches, message: '多个精确型号结果对应不同 C 编号，请用 lcscId 指定。' };
        return { queriedBy: 'model', matchedCandidate: r.exactMatches, ...(await fetchLcscInfo(codes[0])) };
      }),
    }));

    register(defineTool({
      name: 'easyeda_datasheet',
      description: '按立创商城 C 编号取真实 PDF 数据手册，缓存到插件 cache/datasheets，并在 PDF 原文中按关键词搜索，返回原文摘录和页码。action=info 只查商城参数；fetch 下载/确认缓存；search 下载(若未缓存)并检索。PDF 没有命中时不会编造。',
      parameters: {
        sessionId: sessionParam,
        action: { type: 'string', enum: ['info', 'fetch', 'search'], description: '默认 search（需要 query）；info 查参数；fetch 只缓存 PDF。' },
        lcscId: { type: 'string', required: true, description: '立创商城编号 C...' },
        query: { type: 'string', description: 'PDF 原文关键词（action=search 时必填）；可使用型号、引脚编号、参数词。' },
        maxResults: { type: 'integer', description: '原文命中上限 1..50，默认 12。' },
        context: { type: 'integer', description: '每条摘录上下文字符数 20..500，默认 160。' },
      },
      output: textOutput,
      timeoutMs: 180000,
      execute: wrap('easyeda_datasheet', async (args) => {
        const action = args.action || 'search';
        if (action === 'info') return { source: 'LCSC product detail JSON', ...(await fetchLcscInfo(args.lcscId)) };
        if (action === 'fetch') return { source: 'LCSC product detail JSON and downloaded PDF', ...(await ensureDatasheetPdf(args.lcscId)) };
        if (action === 'search') return await searchDatasheet(args.lcscId, args);
        throw Object.assign(new Error('未知 datasheet action。'), { code: 'UNKNOWN_ACTION' });
      }),
    }));

    register(defineTool({
      name: 'easyeda_schematic_edit',
      description: '实时操作当前激活原理图（只操作可见 EDA 会话）。两阶段：先不带 planToken 调用，返回 changes 清单但绝不修改；经用户确认后，用完全相同参数加 planToken 再调用才执行，执行后回读验证。动作：place(精确 lcscId/deviceUuid 放置)、wire、net_label、power_flag、move、delete、save。',
      parameters: {
        sessionId: sessionParam,
        action: { type: 'string', required: true, enum: ['place', 'wire', 'net_label', 'power_flag', 'move', 'delete', 'save'], description: '固定动作。放置器件只接受精确 lcscId 或 deviceUuid+libraryUuid，关键词搜索用 easyeda_part_search。' },
        planToken: { type: 'string', description: '仅在用户看过 changes 并明确确认后，把上一次返回的 token 原样传入；同一次确认只可使用一次。' },
        lcscId: { type: 'string', description: 'place：立创商城编号（如 C21190）。' },
        deviceUuid: { type: 'string', description: 'place：EDA 库器件 uuid（需同时给 libraryUuid）。' },
        libraryUuid: { type: 'string', description: 'place 与 deviceUuid 配套的库 uuid。' },
        x: { type: 'number', description: '坐标 X：place、net_label、power_flag、绝对移动；单位 0.01 inch。' },
        y: { type: 'number', description: '坐标 Y：place、net_label、power_flag、绝对移动；单位 0.01 inch。' },
        rotation: { type: 'number', description: '角度，默认 0（place、net_label、power_flag）。' },
        mirror: { type: 'boolean', description: 'place/power_flag 是否镜像，默认 false。' },
        designator: { type: 'string', description: 'place 可选位号；不填自动取下一个空闲位号。' },
        points: { type: 'array', items: { type: 'number' }, description: 'wire 的扁平折线坐标 [x1,y1,x2,y2,...]。' },
        net: { type: 'string', description: 'wire/net_label 网络名，或 power_flag 的电源/地网络名。' },
        identification: { type: 'string', enum: ['Power', 'Ground', 'AnalogGround', 'ProtectGround'], description: 'power_flag 的符号类型；Power 用于 VCC 等电源，Ground 用于 GND。' },
        targets: { type: 'array', items: { type: 'string' }, description: 'move：位号或 primitiveId 列表。' },
        dx: { type: 'number', description: 'move：相对 X 位移。' },
        dy: { type: 'number', description: 'move：相对 Y 位移。' },
        kind: { type: 'string', enum: ['component', 'wire', 'net_label', 'power_flag'], description: 'delete：要删的图元种类（power_flag 指电源/地标识）。' },
        ids: { type: 'array', items: { type: 'string' }, description: 'delete：要删的 primitiveId（器件也接受位号）。' },
      },
      output: textOutput,
      timeoutMs: 180000,
      execute: wrap('easyeda_schematic_edit', async (args) => {
        const s = await sessionOf(args);
        return await schematicEdit(s, args);
      }),
    }));

    register(defineTool({
      name: 'easyeda_schematic_verify',
      description: '读取当前原理图的设计/制造数据：drc=运行 ERC 并返回告警/错误（strict 默认 true），netlist=getNetlist 文本解析，bom=按 EDA 当前工程导出 BOM 文本。只读，不修改电路。',
      parameters: {
        sessionId: sessionParam,
        action: { type: 'string', required: true, enum: ['drc', 'netlist', 'bom'], description: 'drc=ERC，netlist=网表，bom=物料清单。' },
        strict: { type: 'boolean', description: 'ERC 是否把 warning 视为失败，默认 true。' },
        ui: { type: 'boolean', description: '是否在 EDA 界面显示 ERC 面板，默认 true。' },
      },
      output: textOutput,
      timeoutMs: 180000,
      execute: wrap('easyeda_schematic_verify', async (args) => {
        const s = await sessionOf(args);
        return await schematicVerify(s.sessionId, args);
      }),
    }));

    register(defineTool({
      name: 'easyeda_pcb_edit',
      description: '实时操作当前激活的 PCB（只操作可见 EDA 会话）。两阶段：先不带 planToken 调用取得 changes 清单，绝不修改；用户确认后用完全相同参数加 planToken 执行，执行后回读。动作：move、route、via、pour、board_outline、replace_footprint、delete、save。replace_footprint 高风险：焊盘网络不会自动迁移、可能断线。',
      parameters: {
        sessionId: sessionParam,
        action: { type: 'string', required: true, enum: ['move', 'route', 'via', 'pour', 'board_outline', 'replace_footprint', 'delete', 'save'], description: '固定动作。' },
        planToken: { type: 'string', description: '仅用户看过 changes 并确认后传入。' },
        target: { type: 'string', description: 'move/replace_footprint 的单个器件位号或 primitiveId。' },
        targets: { type: 'array', items: { type: 'string' }, description: 'move 的多个位号/primitiveId。' },
        dx: { type: 'number', description: 'move：相对 X 位移（mil）。' },
        dy: { type: 'number', description: 'move：相对 Y 位移（mil）。' },
        x: { type: 'number', description: '目标坐标/起点/过孔/板框原点（mil），按 action 解释。' },
        y: { type: 'number', description: '目标坐标/起点/过孔/板框原点（mil），按 action 解释。' },
        x1: { type: 'number', description: 'route 起点 X（mil）。' }, y1: { type: 'number', description: 'route 起点 Y（mil）。' },
        x2: { type: 'number', description: 'route 终点 X（mil）。' }, y2: { type: 'number', description: 'route 终点 Y（mil）。' },
        net: { type: 'string', description: 'route/via/pour 必须使用当前 PCB 已存在的网络名。' },
        layer: { type: 'integer', description: 'route/pour 的铜层，1..32，默认 1（顶层）。' },
        width: { type: 'number', description: 'route 线宽或 pour 矩形宽（mil），默认 route 10；板框需 width+height。' },
        height: { type: 'number', description: 'pour/board_outline 的矩形高度（mil）。' },
        holeDiameter: { type: 'number', description: 'via 孔径（mil），默认 12。' },
        diameter: { type: 'number', description: 'via 外径（mil），默认 24，必须大于孔径。' },
        outlineId: { type: 'string', description: 'board_outline 修改多个板框时指定 primitiveId；仅有一个可省略。' },
        lcscId: { type: 'string', description: 'replace_footprint 新器件的精确 C 编号。' },
        deviceUuid: { type: 'string', description: 'replace_footprint 的精确 EDA 库器件 uuid。' },
        libraryUuid: { type: 'string', description: '与 deviceUuid 配套。' },
        kind: { type: 'string', enum: ['component', 'track', 'via', 'pour', 'outline'], description: 'delete 种类。' },
        ids: { type: 'array', items: { type: 'string' }, description: 'delete：primitiveId 列表（器件也接受位号）。' },
      },
      output: textOutput,
      timeoutMs: 180000,
      execute: wrap('easyeda_pcb_edit', async (args) => {
        const s = await sessionOf(args);
        return await pcbEdit(s, args);
      }),
    }));

    register(defineTool({
      name: 'easyeda_pcb_verify',
      description: '检查当前 PCB 或导出制造数据。drc=运行/读取 DRC（返回详细违规）；gerber=导出 Gerber ZIP 到插件 cache/exports（已有同名绝不覆盖）；pick_place=坐标 CSV 文本（mm 默认）；bom/netlist=PCB 制造 BOM/网表文本。只读，不修改电路。',
      parameters: {
        sessionId: sessionParam,
        action: { type: 'string', required: true, enum: ['drc', 'gerber', 'pick_place', 'bom', 'netlist'], description: '检查或导出种类。' },
        strict: { type: 'boolean', description: 'PCB DRC 严格模式，默认 true。' },
        ui: { type: 'boolean', description: '是否在 EDA 界面显示 DRC 面板，默认 true。' },
        name: { type: 'string', description: '导出文件基础名（不含路径）；会做文件名清理。Gerber 已存在同名会报错而不覆盖。' },
        unit: { type: 'string', enum: ['mm', 'inch'], description: 'pick_place 单位，默认 mm。' },
      },
      output: textOutput,
      timeoutMs: 180000,
      execute: wrap('easyeda_pcb_verify', async (args) => {
        const s = await sessionOf(args);
        if (args.action === 'drc') {
          let st = args.strict, u = args.ui;
          return await pcbVerify(s.sessionId, { ...args, strict: st !== false, ui: u !== false });
        }
        return await pcbVerify(s.sessionId, { ...args });
      }),
    }));

    register(defineTool({
      name: 'easyeda_lesson_record',
      description: '把一次失败或实机经验保存到本机插件经验库（第一版，cache/lessons.json）。只持久化 summary、details、tool、action、errorCode、tags；不自动采集项目、会话或参数。自由文本里的路径和 UUID 会替换为占位符。相同 tool+action+errorCode+summary 自动去重合并，不产生重复条目。',
      parameters: {
        summary: { type: 'string', required: true, description: '一句话通用经验/根因规则，最长 400 字符；不要写工程名或路径。' },
        details: { type: 'string', description: '可选：触发条件、现象、根因和下次正确做法，最长 2000 字符。' },
        tool: { type: 'string', description: '受影响工具名（如 easyeda_pcb_edit）；省略为 general。只接受 general 或 easyeda_ 前缀。' },
        action: { type: 'string', description: '可选：该工具内的动作（如 route、drc、place）。' },
        errorCode: { type: 'string', description: '可选：相关机器错误码（如 NET_NOT_FOUND）。' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选关键词标签，最多 12 个，每个最长 32 字符。' },
      },
      output: textOutput,
      timeoutMs: 15000,
      execute: wrap('easyeda_lesson_record', async (args) => await recordLesson(args), { lessonTool: true }),
    }));

    register(defineTool({
      name: 'easyeda_lesson_list',
      description: '只读列出本机经验库条目，可按关键词、工具、动作、错误码或标签筛选。返回经验文件路径、版本、总数和条目（含稳定 id、见次数）；文件缺失时返回空库，损坏时明确报错不覆盖。',
      parameters: {
        query: { type: 'string', description: '可选：关键词，按空格分隔需全部命中摘要/详情/标签。' },
        tool: { type: 'string', description: '可选：按工具名精确筛选。' },
        action: { type: 'string', description: '可选：按动作精确筛选。' },
        errorCode: { type: 'string', description: '可选：按错误码精确筛选。' },
        tag: { type: 'string', description: '可选：按单个标签精确筛选。' },
        limit: { type: 'integer', description: '最多返回条数，默认 50。' },
      },
      output: textOutput,
      timeoutMs: 15000,
      execute: wrap('easyeda_lesson_list', async (args) => await listLessons(args), { lessonTool: true }),
    }));

    register(defineTool({
      name: 'easyeda_lesson_delete',
      description: '按 id 删除一条本机经验。两阶段保护：先不带 planToken 调用查看待删条目清单，明确确认后再用相同 id 和 planToken 调用执行。只影响经验库，不修改 EDA 工程。',
      parameters: {
        id: { type: 'string', required: true, description: 'easyeda_lesson_list 返回的稳定 id，形如 lesson_0123456789ab。' },
        planToken: { type: 'string', description: '仅用户看过待删清单并明确确认后传入。' },
      },
      output: textOutput,
      timeoutMs: 15000,
      execute: wrap('easyeda_lesson_delete', async (args) => {
        const id = String(args.id ?? '').trim();
        const gate = await confirmOrPreview({
          tool: 'easyeda_lesson_delete', action: 'delete', args, sessionId: { sessionId: 'local-lesson-store' },
          build: async () => {
            const listed = await listLessons({ limit: 200 });
            const target = listed.lessons.find((x) => x.id === id);
            if (!target) fail('LESSON_NOT_FOUND', `经验库里没有 id=${id || '(空)'}。请先用 easyeda_lesson_list 核对。`);
            return { payload: { id }, changes: [{ kind: 'delete_lesson', id: target.id, summary: target.summary, seen: target.seen }], warnings: ['删除后新会话不会再自动检索这条经验；无撤销。只影响本机经验库，不改 EDA 工程。'] };
          },
        });
        if (!gate.commit) return gate.response;
        return await deleteLesson(gate.payload.id);
      }, { lessonTool: true }),
    }));

    register(defineTool({
      name: 'easyeda_lesson_clear',
      description: '清空本机经验库。两阶段保护：非空时先不带 planToken 调用查看将清除的全部条目与数量，明确确认后再用 planToken 调用执行。只影响经验库，不修改 EDA 工程。',
      parameters: {
        planToken: { type: 'string', description: '仅用户看过将清除的全部条目并明确确认后传入。' },
      },
      output: textOutput,
      timeoutMs: 15000,
      execute: wrap('easyeda_lesson_clear', async (args) => {
        if (!args.planToken) {
          const current = await listLessons({ limit: 1 });
          if (current.total === 0) return { status: 'noop', deleted: 0, remaining: 0, file: current.file, message: '本机经验库已为空，没有删除任何内容。' };
        }
        const gate = await confirmOrPreview({
          tool: 'easyeda_lesson_clear', action: 'clear', args, sessionId: { sessionId: 'local-lesson-store' },
          build: async () => {
            const all = await listLessons({ limit: 200 });
            return { payload: { expected: all.lessons.map((x) => x.id) }, changes: [{ kind: 'clear_lessons', count: all.total, entries: all.lessons.map((x) => ({ id: x.id, summary: x.summary, tool: x.tool, action: x.action })) }], warnings: ['将删除本机经验库全部条目且无法撤销；只影响本机经验库，不改 EDA 工程。'] };
          },
        });
        if (!gate.commit) return gate.response;
        return await clearLessons();
      }, { lessonTool: true }),
    }));
  }, 'dsh-wise-eda.registerTools');
}
