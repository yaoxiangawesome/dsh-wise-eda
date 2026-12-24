import fs from 'node:fs/promises';
import path from 'node:path';
import { invokeEda, EXPORT_DIR } from './cli.js';
import { fail } from './errors.js';
import { readActive } from './read.js';
import { resolvePart } from './lcsc.js';
import { confirmOrPreview } from './state.js';

const WAIT = 'await new Promise(r => setTimeout(r, 500));';

function finite(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n)) fail('INVALID_NUMBER', `${name} 必须是有限数字。`);
  return n;
}
function coord(value, name) {
  const n = finite(value, name);
  if (Math.abs(n) > 1000000) fail('INVALID_COORDINATE', `${name} 超出合理画布范围。`);
  return n;
}
function integer(value, name, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) fail('INVALID_INTEGER', `${name} 必须是 ${min} 到 ${max} 的整数。`);
  return n;
}
function positive(value, name) {
  const n = finite(value, name);
  if (n <= 0 || n > 100000) fail('INVALID_DIMENSION', `${name} 必须大于 0。`);
  return n;
}
function netName(value) {
  const n = String(value ?? '').trim();
  if (!n || n.length > 120 || /[\u0000-\u001f]/.test(n)) fail('INVALID_NET', 'net 不能为空、不能含控制字符，长度不超过 120。');
  return n;
}
function isPcb(snap) {
  if (snap.document?.type !== 3) fail('WRONG_DOCUMENT_TYPE', `该动作只能操作当前 PCB，但当前是 ${snap.document?.kind || '未知'}（type=${snap.document?.type}）。请先在 EDA 界面切到 PCB 标签；工具不会自动切换或改别的文档。`);
}
function safeStem(value, fallback) {
  const s = String(value ?? '').trim().replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_').slice(0, 80);
  return s || fallback;
}
function decodeFileBytes(ab) {
  const b = new Uint8Array(ab);
  const utf16 = b.length >= 2 && b[0] === 255 && b[1] === 254;
  return new TextDecoder(utf16 ? 'utf-16le' : 'utf-8').decode(b);
}

export async function pcbEdit(sessionIdInfo, args) {
  const sid = sessionIdInfo.sessionId;
  const action = args.action;
  let preview;

  if (action === 'move') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 1000 });
      isPcb(snap);
      const keys = Array.isArray(args.targets) ? args.targets.map(String) : args.target !== undefined ? [String(args.target)] : [];
      if (!keys.length) fail('TARGETS_REQUIRED', 'move 需要 targets:["R1"]（位号或 primitiveId）。');
      const deltaMode = args.dx !== undefined || args.dy !== undefined;
      if (deltaMode && (args.dx === undefined || args.dy === undefined)) fail('INVALID_DELTA', '相对移动需同时提供 dx 和 dy。');
      if (!deltaMode && (args.x === undefined || args.y === undefined)) fail('INVALID_MOVE', '请提供 dx、dy（相对），或 x、y（绝对，仅单个目标）。');
      if (!deltaMode && keys.length !== 1) fail('INVALID_MOVE', '绝对坐标 x/y 一次只能移动一个器件；多器件请用 dx/dy。');
      const ops = [];
      for (const key of keys) {
        const c = snap.components.find((x) => x.primitiveId === key || x.designator === key);
        if (!c) fail('COMPONENT_NOT_FOUND', `当前 PCB 找不到器件 "${key}"。不会按近似名字猜测。`);
        if (ops.some((o) => o.primitiveId === c.primitiveId)) fail('DUPLICATE_TARGET', `器件 ${key} 重复出现。`);
        const to = deltaMode ? { x: c.x + finite(args.dx, 'dx'), y: c.y + finite(args.dy, 'dy') } : { x: coord(args.x, 'x'), y: coord(args.y, 'y') };
        ops.push({ primitiveId: c.primitiveId, designator: c.designator, from: { x: c.x, y: c.y }, to });
      }
      return { payload: { ops }, changes: ops.map((o) => ({ kind: 'move_pcb_component', designator: o.designator, primitiveId: o.primitiveId, from: o.from, to: o.to })) };
    };
  } else if (action === 'route') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 1000 });
      isPcb(snap);
      const net = netName(args.net);
      if (!Array.isArray(snap.nets) || !snap.nets.includes(net)) fail('NET_NOT_FOUND', `当前 PCB 网络中找不到 ${net}，不会创建拼写不同的网络。`);
      const layer = integer(args.layer ?? 1, 'layer', 1, 32);
      const x1 = coord(args.x1, 'x1'), y1 = coord(args.y1, 'y1'), x2 = coord(args.x2, 'x2'), y2 = coord(args.y2, 'y2');
      if (x1 === x2 && y1 === y2) fail('ZERO_LENGTH_TRACK', '走线起点和终点不能相同。');
      const width = args.width === undefined ? 10 : positive(args.width, 'width');
      return { payload: { net, layer, x1, y1, x2, y2, width }, changes: [{ kind: 'create_pcb_track', net, layer, from: { x: x1, y: y1 }, to: { x: x2, y: y2 }, width }], warnings: ['这是直线走线；请自行确认角度、间距与 DRC。'] };
    };
  } else if (action === 'via') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 1000 });
      isPcb(snap);
      const net = netName(args.net);
      if (!Array.isArray(snap.nets) || !snap.nets.includes(net)) fail('NET_NOT_FOUND', `当前 PCB 网络中找不到 ${net}。`);
      const x = coord(args.x, 'x'), y = coord(args.y, 'y');
      const holeDiameter = args.holeDiameter === undefined ? 12 : positive(args.holeDiameter, 'holeDiameter');
      const diameter = args.diameter === undefined ? 24 : positive(args.diameter, 'diameter');
      if (diameter <= holeDiameter) fail('INVALID_VIA_SIZE', '过孔外径 diameter 必须大于孔径 holeDiameter。');
      return { payload: { net, x, y, holeDiameter, diameter }, changes: [{ kind: 'create_pcb_via', net, at: { x, y }, holeDiameter, diameter }], warnings: ['只创建过孔，不会自动连接到已有走线；请用 easyeda_read 和 DRC 确认。'] };
    };
  } else if (action === 'pour') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 1000 });
      isPcb(snap);
      const net = netName(args.net);
      if (!Array.isArray(snap.nets) || !snap.nets.includes(net)) fail('NET_NOT_FOUND', `当前 PCB 网络中找不到 ${net}。`);
      const layer = integer(args.layer ?? 1, 'layer', 1, 32);
      const x = coord(args.x, 'x'), y = coord(args.y, 'y');
      const width = positive(args.width, 'width'), height = positive(args.height, 'height');
      return { payload: { net, layer, x, y, width, height, name: `dsh_${Date.now()}_${safeStem(args.name, 'pour')}` }, changes: [{ kind: 'create_pcb_copper_pour', net, layer, rectangle: { x, y, width, height }, then: '重建全部铜区以填充' }], warnings: ['覆铜基于当前规则计算；创建后只读回铺铜边框和重建结果，必须再用 DRC 验证。'] };
    };
  } else if (action === 'board_outline') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 1000 });
      isPcb(snap);
      const outlines = snap.boardOutlines || [];
      let current = null;
      if (args.outlineId) {
        current = outlines.find((o) => o.primitiveId === String(args.outlineId));
        if (!current) fail('OUTLINE_NOT_FOUND', `当前 PCB 板框图层没有 ${args.outlineId}。`);
      } else if (outlines.length === 1) current = outlines[0];
      else if (outlines.length > 1) fail('OUTLINE_AMBIGUOUS', '当前有多个板框图元，请用 outlineId 指定要修改哪一个（先 easyeda_read）。');
      const x = coord(args.x, 'x'), y = coord(args.y, 'y');
      const width = positive(args.width, 'width'), height = positive(args.height, 'height');
      return { payload: { mode: current ? 'modify' : 'create', outlineId: current?.primitiveId ?? null, x, y, width, height, polygon: ['R', x, y, width, height, 0, 0] }, changes: [{ kind: current ? 'modify_board_outline_rect' : 'create_board_outline_rect', outlineId: current?.primitiveId ?? null, from: current?.polygon ?? null, to: { x, y, width, height } }], warnings: ['板框（边框层）大小会改变板子外形，可能导致已有元件/走线与边框冲突；修改后请跑 DRC。工具不会删除已放置器件。'] };
    };
  } else if (action === 'replace_footprint') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 1000 });
      isPcb(snap);
      const key = String(args.target ?? args.designator ?? args.primitiveId ?? '');
      if (!key) fail('TARGET_REQUIRED', 'replace_footprint 需要 target（器件位号或 primitiveId）和 lcscId。');
      const c = snap.components.find((x) => x.designator === key || x.primitiveId === key);
      if (!c) fail('COMPONENT_NOT_FOUND', `当前 PCB 找不到器件 ${key}。`);
      const part = await resolvePart(sid, args);
      const attrs = part.candidate.attributes || {};
      return { payload: { targetId: c.primitiveId, designator: c.designator, x: c.x, y: c.y, rotation: c.rotation, layer: c.layer, primitiveLock: c.primitiveLock === true, how: part.how, lcscId: part.lcscId ?? null, deviceUuid: part.deviceRef.uuid, libraryUuid: part.deviceRef.libraryUuid, candidate: part.candidate }, changes: [{ kind: 'replace_pcb_footprint', designator: c.designator, primitiveId: c.primitiveId, from: { footprint: c.footprint, model: c.model, pins: c.pins }, to: { lcscId: part.lcscId ?? null, deviceUuid: part.deviceRef.uuid, model: part.candidate.model, footprint: part.candidate.footprintName, value: attrs.Value ?? null, at: { x: c.x, y: c.y, rotation: c.rotation, layer: c.layer } }, note: '高风险：焊盘网络不会自动迁移、可能断线。原子器件删除后由同一器件库新封装在相同坐标重建，旧焊盘网络不会自动继承，需要重新导入更改或手工处理连接。' }], warnings: ['高风险：焊盘网络不会自动迁移、可能断线。不同封装焊盘数量/位置可能不同，替换不会自动保留旧网络分配；新器件的未连接焊盘可能使原有布线断开。仅在你确认替换后执行，建议对测试工程先备份。'] };
    };
  } else if (action === 'delete') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 1000 });
      isPcb(snap);
      const kind = String(args.kind || '');
      const allowed = new Set(['component', 'track', 'via', 'pour', 'outline']);
      if (!allowed.has(kind)) fail('INVALID_KIND', 'delete 的 kind 只能是 component, track, via, pour, outline。');
      if (!Array.isArray(args.ids) || !args.ids.length) fail('IDS_REQUIRED', 'delete 需要非空 ids 数组。');
      const ids = Array.from(new Set(args.ids.map(String)));
      const source = kind === 'component' ? snap.components : kind === 'track' ? snap.tracks : kind === 'via' ? snap.vias : kind === 'pour' ? snap.pours : snap.boardOutlines;
      const ops = [];
      for (const id of ids) {
        const item = (source || []).find((x) => x.primitiveId === id || (kind === 'component' && x.designator === id));
        if (!item) fail('TARGET_NOT_FOUND', `当前 PCB 找不到 ${kind} "${id}"。`);
        ops.push({ id: item.primitiveId, label: item.designator || `${kind} ${item.net || ''} ${item.x ?? ''},${item.y ?? ''}`.trim() });
      }
      return { payload: { kind, ids: ops.map((o) => o.id), labels: ops.map((o) => o.label) }, changes: ops.map((o) => ({ kind: 'delete_pcb_' + kind, primitiveId: o.id, target: o.label })), warnings: ['这是删除操作；必须取得用户明确同意后才执行。'] };
    };
  } else if (action === 'save') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 20 });
      isPcb(snap);
      return { payload: { documentUuid: snap.document.uuid, project: snap.project.friendlyName }, changes: [{ kind: 'save_pcb', documentUuid: snap.document.uuid, project: snap.project.friendlyName, note: '原地保存当前 PCB 文档（会覆盖该文档当前已保存版本）。' }], warnings: ['保存会写回当前工程的 PCB；不会另存副本。'] };
    };
  } else {
    fail('UNKNOWN_ACTION', `easyeda_pcb_edit 不支持 action=${action}。可用：move, route, via, pour, board_outline, replace_footprint, delete, save。`);
  }

  const gate = await confirmOrPreview({ tool: 'easyeda_pcb_edit', action, args, sessionId: sessionIdInfo, build: preview });
  if (!gate.commit) return gate.response;
  const p = gate.payload;
  let code;
  if (action === 'move') {
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==3) throw new Error('当前不是 PCB，已停止。');
const ops=${JSON.stringify(p.ops)};
for (const o of ops) {
  const c=await eda.pcb_PrimitiveComponent.get(o.primitiveId); if(!c) throw new Error('找不到器件 '+o.designator);
  await eda.pcb_PrimitiveComponent.modify(o.primitiveId,{x:o.to.x,y:o.to.y});
  await new Promise(r=>setTimeout(r,350));
}
${WAIT}
const all=await eda.pcb_PrimitiveComponent.getAll(); const got=[];
for(const o of ops){const c=all.find(v=>v.primitiveId===o.primitiveId); if(!c)throw new Error('移动后找不到 '+o.designator); if(Math.abs(c.x-o.to.x)>0.1||Math.abs(c.y-o.to.y)>0.1)throw new Error('移动回读偏差 '+o.designator+': ('+c.x+','+c.y+')'); got.push({designator:c.designator,primitiveId:c.primitiveId,x:c.x,y:c.y});}
return {verification:{ok:true,components:got}};
`;
    const res = await invokeEda(sid, code, { label: 'pcb_move', timeoutMs: 45000 });
    return { status: 'applied', action, changes: p.ops.map((o) => ({ kind: 'move_pcb_component', designator: o.designator, primitiveId: o.primitiveId, from: o.from, to: o.to })), verification: res.verification };
  }
  if (action === 'route') {
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==3) throw new Error('当前不是 PCB，已停止。');
const before=await eda.pcb_PrimitiveLine.getAll();
const r=await eda.pcb_PrimitiveLine.create(${JSON.stringify(p.net)},${p.layer},${p.x1},${p.y1},${p.x2},${p.y2},${p.width},false);
await new Promise(r=>setTimeout(r,800));
const after=await eda.pcb_PrimitiveLine.getAll();
if(after.length<=before.length) throw new Error('创建走线后回读数量未增加。');
const hit=(r&&r.primitiveId)?after.find(l=>l.primitiveId===r.primitiveId):after.find(l=>l.net===${JSON.stringify(p.net)}&&l.layer===${p.layer}&&l.endX===${p.x2}&&l.endY===${p.y2});
if(!hit) throw new Error('创建后回读找不到新走线。');
return {verification:{ok:true,trackCountBefore:before.length,trackCountAfter:after.length,track:hit,returned:r?{primitiveId:r.primitiveId}:null}};
`;
    const res = await invokeEda(sid, code, { label: 'pcb_route', timeoutMs: 45000 });
    return { status: 'applied', action, changes: [{ kind: 'create_pcb_track', net: p.net, layer: p.layer, from: { x: p.x1, y: p.y1 }, to: { x: p.x2, y: p.y2 }, width: p.width }], verification: res.verification };
  }
  if (action === 'via') {
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==3) throw new Error('当前不是 PCB，已停止。');
const before=await eda.pcb_PrimitiveVia.getAll();
const r=await eda.pcb_PrimitiveVia.create(${JSON.stringify(p.net)},${p.x},${p.y},${p.holeDiameter},${p.diameter});
${WAIT}
const after=await eda.pcb_PrimitiveVia.getAll();
if(after.length<=before.length) throw new Error('创建过孔后回读数量未增加。');
const hit=after.find(v=>v.primitiveId===r?.primitiveId)||after.find(v=>v.net===${JSON.stringify(p.net)}&&v.x===${p.x}&&v.y===${p.y});
if(!hit)throw new Error('创建后回读找不到新过孔。');
return {verification:{ok:true,viaCountBefore:before.length,viaCountAfter:after.length,via:hit,returned:r}};
`;
    const res = await invokeEda(sid, code, { label: 'pcb_via', timeoutMs: 45000 });
    return { status: 'applied', action, changes: [{ kind: 'create_pcb_via', net: p.net, at: { x: p.x, y: p.y }, holeDiameter: p.holeDiameter, diameter: p.diameter }], verification: res.verification };
  }
  if (action === 'pour') {
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==3) throw new Error('当前不是 PCB，已停止。');
const before=await eda.pcb_PrimitivePour.getAll();
const poly=eda.pcb_MathPolygon.createPolygon(${JSON.stringify(['R', p.x, p.y, p.width, p.height, 0, 0])});
const r=await eda.pcb_PrimitivePour.create(${JSON.stringify(p.net)},${p.layer},poly);
if(!r||!r.primitiveId) throw new Error('创建铺铜边框返回空。');
await new Promise(r=>setTimeout(r,500));
let rebuilt=null,rebuildError=null; try{ rebuilt=await eda.pcb_PrimitivePour.rebuildAllCopperRegions(); }catch(e){ rebuildError=String(e); }
await new Promise(r=>setTimeout(r,800));
const after=await eda.pcb_PrimitivePour.getAll();
const hit=after.find(v=>v.primitiveId===r.primitiveId); if(!hit) throw new Error('创建后回读找不到铺铜边框。');
return {verification:{ok:true,pourCountBefore:before.length,pourCountAfter:after.length,pour:hit,createdPrimitiveId:r.primitiveId,rebuildFilledGroups:Array.isArray(rebuilt)?rebuilt.length:null,rebuildError}};
`;
    const res = await invokeEda(sid, code, { label: 'pcb_pour', timeoutMs: 120000 });
    return { status: 'applied', action, changes: [{ kind: 'create_pcb_copper_pour', net: p.net, layer: p.layer, rectangle: { x: p.x, y: p.y, width: p.width, height: p.height }, pourName: p.name }], verification: res.verification };
  }
  if (action === 'board_outline') {
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==3) throw new Error('当前不是 PCB，已停止。');
const poly=eda.pcb_MathPolygon.createPolygon(${JSON.stringify(p.polygon)});
let r=null;
${p.mode === 'modify' ? `r=await eda.pcb_PrimitivePolyline.modify(${JSON.stringify(p.outlineId)},{polygon:poly,lineWidth:10});` : `const previous=(await eda.pcb_PrimitivePolyline.getAll()).filter(x=>Number(x.layer)===11); if(previous.length) throw new Error('创建前板框已变化，已停止。'); r=await eda.pcb_PrimitivePolyline.create('',11,poly,10,false);`}
await new Promise(r=>setTimeout(r,700));
let zoom=null;try{zoom=await eda.pcb_Document.zoomToBoardOutline();}catch(e){}
const after=(await eda.pcb_PrimitivePolyline.getAll()).filter(x=>Number(x.layer)===11);
const id=${p.mode === 'modify' ? JSON.stringify(p.outlineId) : 'r?.primitiveId'};
const hit=after.find(x=>x.primitiveId===id); if(!hit) throw new Error('修改/创建后回读找不到板框。');
return {verification:{ok:true,outlineId:hit.primitiveId,polygon:hit.polygon,zoom}};
`;
    const res = await invokeEda(sid, code, { label: 'pcb_outline', timeoutMs: 45000 });
    return { status: 'applied', action, changes: [{ kind: p.mode === 'modify' ? 'modify_board_outline_rect' : 'create_board_outline_rect', outlineId: p.outlineId, to: { x: p.x, y: p.y, width: p.width, height: p.height } }], verification: res.verification };
  }
  if (action === 'replace_footprint') {
    const lcsc = p.lcscId ? JSON.stringify(p.lcscId) : 'null';
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==3) throw new Error('当前不是 PCB，已停止。');
const old=(await eda.pcb_PrimitiveComponent.getAll()).find(c=>c.primitiveId===${JSON.stringify(p.targetId)}); if(!old) throw new Error('目标器件已不存在，已停止。');
const dev=${lcsc}!==null ? await eda.lib_Device.getByLcscIds(${lcsc}) : await eda.lib_Device.get(${JSON.stringify(p.deviceUuid)},${JSON.stringify(p.libraryUuid)}??undefined);
if(!dev) throw new Error('EDA 库找不到指定替换器件，已停止，未删除旧件。');
const created=await eda.pcb_PrimitiveComponent.create(dev,${p.layer},${p.x},${p.y},${p.rotation},${p.primitiveLock});
if(!created||!created.primitiveId) throw new Error('创建新器件返回空，未删除旧件。');
await new Promise(r=>setTimeout(r,800));
let modified=null,modifyError=null; try{ modified=await eda.pcb_PrimitiveComponent.modify(created.primitiveId,{designator:${JSON.stringify(p.designator)}}); }catch(e){ modifyError=String(e); }
await new Promise(r=>setTimeout(r,350));
let deleted=null,deleteError=null; try{ deleted=await eda.pcb_PrimitiveComponent.delete([${JSON.stringify(p.targetId)}]); }catch(e){ deleteError=String(e); }
await new Promise(r=>setTimeout(r,800));
const after=await eda.pcb_PrimitiveComponent.getAll(); const fresh=after.find(c=>c.primitiveId===created.primitiveId); const oldStill=after.some(c=>c.primitiveId===${JSON.stringify(p.targetId)});
let pins=[]; if(fresh) try{pins=await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(fresh.primitiveId);}catch{}
return {verification:{ok:!!fresh&&!oldStill,newPrimitiveId:created.primitiveId,oldPrimitiveId:${JSON.stringify(p.targetId)},oldStillPresent:oldStill,designator:fresh?.designator??null,model:fresh?.manufacturerId??null,footprint:fresh?.footprint??null,pins:(pins||[]).map(q=>({padNumber:q.padNumber,net:q.net||null,x:q.x,y:q.y})),modifyError,deleteError,rawDeleted:deleted}};
`;
    const res = await invokeEda(sid, code, { label: 'pcb_replace_footprint', timeoutMs: 60000 });
    if (res.verification?.modifyError || res.verification?.deleteError || !res.verification?.ok) throw Object.assign(new Error('替换封装部分步骤异常，请立即用 easyeda_read 检查当前 PCB：' + JSON.stringify(res.verification)), { code: 'REPLACE_INCOMPLETE' });
    return { status: 'applied', action, changes: [{ kind: 'replace_pcb_footprint', designator: p.designator, newPrimitiveId: res.verification.newPrimitiveId, footprint: p.candidate.footprintName, model: p.candidate.model }], warnings: ['焊盘网络不会自动迁移、可能断线：旧器件上的网络分配没有自动迁移；请使用 easyeda_read 检查新焊盘 net 并按需重新导入网络/重新布线。'], verification: res.verification };
  }
  if (action === 'delete') {
    const api = { component: 'eda.pcb_PrimitiveComponent', track: 'eda.pcb_PrimitiveLine', via: 'eda.pcb_PrimitiveVia', pour: 'eda.pcb_PrimitivePour', outline: 'eda.pcb_PrimitivePolyline' }[p.kind];
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==3) throw new Error('当前不是 PCB，已停止。');
const api=${api}; const ids=${JSON.stringify(p.ids)};
const before=await api.getAll(); if(ids.some(id=>!before.some(x=>x.primitiveId===id))) throw new Error('部分目标已不存在，已停止整批删除。');
const r=await api.delete(ids); ${WAIT}
const after=await api.getAll(); const still=ids.filter(id=>after.some(x=>x.primitiveId===id));
if(still.length) throw new Error('删除后仍读到图元：'+still.join(','));
return {verification:{ok:true,kind:${JSON.stringify(p.kind)},removed:ids,beforeCount:before.length,afterCount:after.length,apiResult:r}};
`;
    const res = await invokeEda(sid, code, { label: 'pcb_delete', timeoutMs: 45000 });
    return { status: 'applied', action, changes: p.labels.map((label, i) => ({ kind: 'delete_pcb_' + p.kind, primitiveId: p.ids[i], target: label })), verification: res.verification };
  }
  if (action === 'save') {
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==3) throw new Error('当前不是 PCB，已停止。');
const r=await eda.pcb_Document.save(); if(r!==true) throw new Error('pcb_Document.save() 返回 '+String(r));
await new Promise(r=>setTimeout(r,700));
return {verification:{ok:true,saved:true,documentUuid:${JSON.stringify(p.documentUuid)},active:true}};
`;
    const res = await invokeEda(sid, code, { label: 'pcb_save', timeoutMs: 60000 });
    return { status: 'applied', action, changes: [{ kind: 'save_pcb', documentUuid: p.documentUuid, project: p.project }], verification: res.verification };
  }
  fail('UNREACHABLE', '未知 PCB 动作。');
}

export async function pcbVerify(sessionId, { action, strict = true, ui = true, unit = 'mm', name, format = 'gerber' }) {
  const snap = await readActive(sessionId, { maxItems: 1000 });
  isPcb(snap);
  if (action === 'drc') {
    const raw = await invokeEda(sessionId, `
let detailed=null,detailError=null; try{detailed=await eda.pcb_Drc.checkDetailed({includeGroups:true});}catch(e){detailError=String(e)}
let shown=null,showError=null; try{shown=await eda.pcb_Drc.check(${JSON.stringify(strict)},${JSON.stringify(ui)},true);}catch(e){showError=String(e)}
let last=null; try{last=await eda.pcb_Drc.getDrcResult();}catch(e){}
return {shown,detailed,detailError,showError,last};
`, { label: 'pcb_drc', timeoutMs: 120000 });
    const d = raw.detailed || raw.last;
    const passed = d?.state === 'passed' || d?.failedItems?.length === 0 || raw.shown === true;
    return { document: snap.document, project: snap.project, kind: 'drc', strict, passed, uiCallReturned: raw.shown, detailed: raw.detailed, last: raw.last, detailError: raw.detailError || raw.showError || null };
  }
  if (action === 'gerber') {
    const raw = await invokeEda(sessionId, `
const f=await eda.pcb_ManufactureData.getGerberFile(${JSON.stringify(safeStem(name, 'dsh-easyeda-gerber'))});
if(!f)return {missing:true}; const ab=new Uint8Array(await f.arrayBuffer()); if(ab.length>25000000) throw new Error('Gerber 文件超过 25MB，请到 EDA 界面手动导出。');
let bin=''; const C=0x8000; for(let i=0;i<ab.length;i+=C) bin+=String.fromCharCode(...ab.subarray(i,i+C));
return {missing:false,name:f.name||'gerber.zip',type:f.type||'',size:ab.length,data:btoa(bin)};
`, { label: 'pcb_gerber', timeoutMs: 120000 });
    if (raw.missing) fail('EXPORT_EMPTY', 'EDA 返回空 Gerber 文件；请确认当前 PCB 有内容且已准备好导出。');
    let fileName = safeStem(raw.name || name || 'dsh-easyeda-gerber.zip', 'dsh-easyeda-gerber.zip');
    if (!/\.zip$/i.test(fileName)) fileName += '.zip';
    const written = await writeExportFile(EXPORT_DIR, fileName, raw.data);
    return { document: snap.document, project: snap.project, kind: 'gerber', file: { path: written, name: path.basename(written), size: raw.size, mimeType: raw.type || 'application/zip' }, note: 'Gerber 是压缩包；已保存到插件导出缓存。已存在的同名文件绝不覆盖，请换一个 name。' };
  }
  if (action === 'pick_place') {
    const raw = await invokeEda(sessionId, `
const f=await eda.pcb_ManufactureData.getPickAndPlaceFile(${JSON.stringify(safeStem(name, 'dsh-easyeda-cpl'))},'csv',${JSON.stringify(unit)});
if(!f)return {missing:true}; const ab=new Uint8Array(await f.arrayBuffer()); const b=new Uint8Array(ab); const u=b.length>=2&&b[0]===255&&b[1]===254; return {missing:false,name:f.name,type:f.type,size:ab.length,text:new TextDecoder(u?'utf-16le':'utf-8').decode(ab)};
`, { label: 'pcb_pick_place', timeoutMs: 60000 });
    if (raw.missing) fail('EXPORT_EMPTY', 'EDA 返回空坐标文件。');
    return { document: snap.document, project: snap.project, kind: 'pick_place', unit, file: { name: raw.name, type: raw.type, size: raw.size }, text: raw.text };
  }
  if (action === 'bom' || action === 'netlist') {
    const isBom = action === 'bom';
    const raw = await invokeEda(sessionId, isBom ? `
const f=await eda.pcb_ManufactureData.getBomFile(${JSON.stringify(safeStem(name, 'dsh-easyeda-pcb-bom'))},'csv');
if(!f)return {missing:true}; const ab=new Uint8Array(await f.arrayBuffer()); const b=new Uint8Array(ab); const u=b.length>=2&&b[0]===255&&b[1]===254; return {missing:false,name:f.name,type:f.type,size:ab.length,text:new TextDecoder(u?'utf-16le':'utf-8').decode(ab)};
` : `
const f=await eda.pcb_ManufactureData.getNetlistFile(${JSON.stringify(safeStem(name, 'dsh-easyeda-pcb-netlist'))});
if(!f)return {missing:true}; const ab=new Uint8Array(await f.arrayBuffer()); const b=new Uint8Array(ab); const u=b.length>=2&&b[0]===255&&b[1]===254; return {missing:false,name:f.name,type:f.type,size:ab.length,text:new TextDecoder(u?'utf-16le':'utf-8').decode(ab)};
`, { label: 'pcb_' + action, timeoutMs: 60000 });
    if (raw.missing) fail('EXPORT_EMPTY', `EDA 返回空 ${action} 数据。`);
    return { document: snap.document, project: snap.project, kind: action, file: { name: raw.name, type: raw.type, size: raw.size }, text: raw.text };
  }
  fail('UNKNOWN_VERIFY_ACTION', 'easyeda_pcb_verify 的 action 只能是 drc / gerber / pick_place / bom / netlist。');
}

/** Write a previously previewed export after the user has confirmed via planToken. */
export async function writeExportFile(dir, fileName, base64) {
  await fs.mkdir(dir, { recursive: true });
  const target = path.resolve(dir, path.basename(fileName));
  if (!target.startsWith(path.resolve(dir) + path.sep)) fail('EXPORT_PATH_ESCAPE', '导出路径越出插件缓存目录，拒绝写入。');
  try { await fs.access(target); fail('EXPORT_EXISTS', `文件已存在：${target}。覆盖已有导出必须由用户另行确认；请换 name 或先手动处理旧文件。`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  await fs.writeFile(target, Buffer.from(base64, 'base64'), { flag: 'wx' });
  return target;
}
