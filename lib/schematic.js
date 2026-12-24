import { invokeEda } from './cli.js';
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
function cleanNet(value) {
  const net = String(value ?? '').trim();
  if (!net || net.length > 120 || /[\u0000-\u001f]/.test(net)) fail('INVALID_NET', '网络名不能为空、不能含控制字符，长度不超过 120。');
  return net;
}
function text(value, name) {
  const s = String(value ?? '').trim();
  if (!s || s.length > 200 || /[\u0000-\u001f]/.test(s)) fail('INVALID_TEXT', `${name} 不能为空或含控制字符。`);
  return s;
}
function isSchematic(snap) {
  if (snap.document?.type !== 1) fail('WRONG_DOCUMENT_TYPE', `该动作只能操作当前原理图，但当前是 ${snap.document?.kind || '未知'}（type=${snap.document?.type}）。请先在 EDA 界面切到原理图标签；工具不会自动切换或改别的文档。`);
}
function pointOnWire(x, y, line) {
  for (let i = 0; i + 3 < line.length; i += 2) {
    const ax = line[i], ay = line[i + 1], bx = line[i + 2], by = line[i + 3];
    if (x < Math.min(ax, bx) - 0.5 || x > Math.max(ax, bx) + 0.5 || y < Math.min(ay, by) - 0.5 || y > Math.max(ay, by) + 0.5) continue;
    const cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (Math.abs(cross) <= 0.5 * Math.hypot(bx - ax, by - ay) + 0.001) return true;
  }
  return false;
}
function findPart(snap, key) {
  return snap.components.find((c) => c.kind === 'part' && (c.designator === key || c.primitiveId === key));
}
function prefixFromCandidate(candidate) {
  const hint = String(candidate?.designatorHint || '').toUpperCase().match(/^([A-Z]+)/);
  if (hint) return hint[1];
  const f = String(candidate?.footprintName || '');
  const m = f.toUpperCase().match(/^(LED|SW|TP|FB|VR|TVS|R|C|L|D|Q|U|J|Y|F)/);
  return m ? m[1] : 'U';
}
function nextDesignator(snap, prefix) {
  let max = 0;
  const rx = new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\d+)$', 'i');
  for (const c of snap.components) { const m = String(c.designator || '').match(rx); if (m) max = Math.max(max, Number(m[1])); }
  return prefix + (max + 1);
}

const PAGE_LOOKUP = `
const docInfo = await eda.dmt_SelectControl.getCurrentDocumentInfo();
const proj = await eda.dmt_Project.getCurrentProjectInfo();
let schematicName=null,pageName=null;
for (const b of (proj?.data || [])) {
  const s = b?.schematic;
  if (!s) continue;
  for (const pg of (s.page || [])) if (pg.uuid === docInfo.uuid) { schematicName=s.name; pageName=pg.name; }
}
if (!schematicName || !pageName) throw new Error('无法从当前工程树定位原理图/图页名；已停止，未修改。');
`;

async function applyAndRead(sessionId, code, label, timeoutMs = 30000) {
  return invokeEda(sessionId, code, { label, timeoutMs });
}

export async function schematicEdit(sessionIdInfo, args) {
  const sid = sessionIdInfo.sessionId;
  const action = args.action;
  let preview;

  if (action === 'place') {
    if ((args.x === undefined) !== (args.y === undefined)) fail('COORDINATES_REQUIRED', 'x 和 y 要么都给，要么都不给以使用自动空位。');
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 500 });
      isSchematic(snap);
      const part = await resolvePart(sid, args);
      let x = args.x === undefined ? null : coord(args.x, 'x');
      let y = args.y === undefined ? null : coord(args.y, 'y');
      if (x === null) {
        const parts = snap.components.filter((c) => c.kind === 'part' && Number.isFinite(c.y));
        x = 300;
        y = parts.length ? Math.max(...parts.map((c) => c.y)) + 160 : 400;
      }
      const rotation = args.rotation === undefined ? 0 : finite(args.rotation, 'rotation');
      const mirror = args.mirror === true;
      let designator = args.designator === undefined ? null : text(args.designator, 'designator').toUpperCase();
      if (designator && !/^[A-Z][A-Z0-9_]{0,23}$/.test(designator)) fail('INVALID_DESIGNATOR', '位号应以字母开头，仅含字母数字/下划线，最多 24 字符。');
      if (!designator) designator = nextDesignator(snap, prefixFromCandidate(part.candidate));
      if (snap.components.some((c) => c.designator === designator)) fail('DESIGNATOR_EXISTS', `位号 ${designator} 已存在，请换位号或移动已有器件。`);
      const payload = { how: part.how, lcscId: part.lcscId ?? null, deviceUuid: part.deviceRef.uuid, libraryUuid: part.deviceRef.libraryUuid, x, y, rotation, mirror, designator, candidate: part.candidate };
      return {
        payload,
        changes: [{ kind: 'place_schematic_component', designator, from: '不存在', to: { x, y, rotation, mirror }, part: { lcscId: part.lcscId ?? null, deviceUuid: part.deviceRef.uuid, model: part.candidate.model, value: part.candidate.attributes?.Value ?? null, footprint: part.candidate.footprintName } }],
        warnings: part.how === 'deviceUuid' ? ['你提供了 deviceUuid，请确认这就是目标器件。'] : [],
      };
    };
  } else if (action === 'wire') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 500 });
      isSchematic(snap);
      if (!Array.isArray(args.points) || args.points.length < 4 || args.points.length % 2 !== 0) fail('INVALID_POINTS', 'points 必须是 [x1,y1,x2,y2,...] 的扁平数字数组，至少 4 个且为偶数个。');
      const points = args.points.map((v, i) => coord(v, `points[${i}]`));
      const net = args.net === undefined || args.net === '' ? null : cleanNet(args.net);
      return { payload: { points, net }, changes: [{ kind: 'create_schematic_wire', net: net ?? '(自动)', points, pointCount: points.length / 2 }], warnings: ['只创建导线图元；请在执行后用 easyeda_schematic_verify action:"erc" 或 easyeda_read 确认连通性。'] };
    };
  } else if (action === 'net_label') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 500 });
      isSchematic(snap);
      const net = cleanNet(args.net);
      const x = coord(args.x, 'x'), y = coord(args.y, 'y');
      const rotation = args.rotation === undefined ? 0 : finite(args.rotation, 'rotation');
      const host = snap.wires.find((w) => pointOnWire(x, y, w.line));
      if (!host) fail('NO_WIRE_AT_POINT', `坐标 (${x}, ${y}) 不在当前原理图任何导线上。请把网络标签放到实际导线端点/节点上；不会创建悬空标签。`);
      if (host.net && host.net !== net) fail('NET_CONFLICT', `该导线已有网络名 ${host.net}，与标签 ${net} 不一致；请先检查，不会覆盖或制造冲突。`);
      if (snap.netLabels.some((a) => a.net === net && Math.abs(a.x - x) < 0.5 && Math.abs(a.y - y) < 0.5)) fail('LABEL_EXISTS', '同一位置已有同名网络标签。');
      return { payload: { net, x, y, rotation, hostWireId: host.primitiveId }, changes: [{ kind: 'add_net_label', net, x, y, rotation, hostWireId: host.primitiveId }], warnings: host.net ? [] : ['添加后网络名将由标签决定；随后请查 DRC。'] };
    };
  } else if (action === 'power_flag') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 500 });
      isSchematic(snap);
      const identification = String(args.identification ?? args.flag ?? 'Power');
      if (!['Power', 'Ground', 'AnalogGround', 'ProtectGround'].includes(identification)) fail('INVALID_FLAG', 'flag 只能是 Power / Ground / AnalogGround / ProtectGround。');
      const net = cleanNet(args.net);
      const x = coord(args.x, 'x'), y = coord(args.y, 'y');
      const rotation = args.rotation === undefined ? 0 : finite(args.rotation, 'rotation');
      return { payload: { identification, net, x, y, rotation, mirror: args.mirror === true }, changes: [{ kind: 'create_power_flag', flag: identification, net, x, y, rotation }] };
    };
  } else if (action === 'move') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 500 });
      isSchematic(snap);
      if (!Array.isArray(args.targets) || args.targets.length === 0 || args.targets.length > 100) fail('TARGETS_REQUIRED', 'targets 必须是非空位号/图元ID数组（最多 100 项）。');
      const hasD = args.dx !== undefined || args.dy !== undefined;
      const hasAbs = args.x !== undefined || args.y !== undefined;
      if (hasD && hasAbs) fail('AMBIGUOUS_MOVE', 'dx/dy 与 x/y 不能同时给。');
      if (!hasD && !hasAbs) fail('MOVE_DELTA_REQUIRED', '请给 dx/dy（相对移动）或 x/y（绝对坐标）。');
      if (hasAbs && (args.x === undefined || args.y === undefined)) fail('COORDINATES_REQUIRED', '绝对移动需要同时给 x 和 y。');
      if (hasAbs && args.targets.length !== 1) fail('ABSOLUTE_MOVE_SINGLE', '绝对坐标 x/y 一次只能移动一个目标；多个目标请用 dx/dy。');
      const dx = hasD && args.dx !== undefined ? coord(args.dx, 'dx') : 0;
      const dy = hasD && args.dy !== undefined ? coord(args.dy, 'dy') : 0;
      const ops = [];
      const seen = new Set();
      for (const key of args.targets.map(String)) {
        const c = findPart(snap, key);
        if (!c) fail('COMPONENT_NOT_FOUND', `当前原理图没有器件位号/ID “${key}”（或它不是普通器件）。`);
        if (seen.has(c.primitiveId)) fail('DUPLICATE_TARGET', `目标 ${key} 重复。`);
        seen.add(c.primitiveId);
        const tx = hasAbs ? coord(args.x, 'x') : c.x + dx;
        const ty = hasAbs ? coord(args.y, 'y') : c.y + dy;
        ops.push({ primitiveId: c.primitiveId, designator: c.designator, from: { x: c.x, y: c.y }, to: { x: tx, y: ty } });
      }
      return { payload: ops, changes: ops.map((o) => ({ kind: 'move_schematic_component', designator: o.designator, primitiveId: o.primitiveId, from: o.from, to: o.to })) };
    };
  } else if (action === 'delete') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 1000 });
      isSchematic(snap);
      const kind = String(args.kind || '');
      if (!['component', 'wire', 'net_label', 'power_flag'].includes(kind)) fail('INVALID_DELETE_KIND', 'kind 只能是 component / wire / net_label / power_flag。');
      if (!Array.isArray(args.ids) || args.ids.length === 0 || args.ids.length > 200) fail('IDS_REQUIRED', 'ids 必须是非空图元 ID（component 也接受位号）数组。');
      const ops = [];
      for (const rawId of args.ids.map(String)) {
        if (kind === 'component') {
          const c = snap.components.find((x) => x.primitiveId === rawId || (x.kind === 'part' && x.designator === rawId));
          if (!c) fail('COMPONENT_NOT_FOUND', `当前原理图找不到器件 ${rawId}。`);
          ops.push({ id: c.primitiveId, label: c.designator || c.kind });
        } else if (kind === 'wire') {
          const w = snap.wires.find((x) => x.primitiveId === rawId);
          if (!w) fail('WIRE_NOT_FOUND', `当前原理图找不到导线 ${rawId}。`);
          ops.push({ id: w.primitiveId, label: `wire ${w.net || '(no net)'}` });
        } else if (kind === 'power_flag') {
          const f = (snap.powerFlags || []).find((x) => x.primitiveId === rawId);
          if (!f) fail('POWER_FLAG_NOT_FOUND', `当前原理图找不到电源/地标识 ${rawId}。`);
          ops.push({ id: f.primitiveId, label: `power_flag ${f.net || ''}@(${f.x},${f.y})` });
        } else {
          const a = snap.netLabels.find((x) => x.primitiveId === rawId);
          if (!a) fail('NET_LABEL_NOT_FOUND', `当前原理图找不到网络标签 ${rawId}。`);
          ops.push({ id: a.primitiveId, label: `net_label ${a.net}@(${a.x},${a.y})` });
        }
      }
      if (new Set(ops.map((o) => o.id)).size !== ops.length) fail('DUPLICATE_TARGET', 'ids 中有重复图元。');
      return { payload: { kind, ids: ops.map((o) => o.id), labels: ops.map((o) => o.label) }, changes: ops.map((o) => ({ kind: 'delete_schematic_' + kind, primitiveId: o.id, target: o.label })), warnings: ['这是删除操作，需要用户明确同意清单后才执行。'] };
    };
  } else if (action === 'save') {
    preview = async () => {
      const snap = await readActive(sid, { maxItems: 20 });
      isSchematic(snap);
      return { payload: { documentUuid: snap.document.uuid, project: snap.project.friendlyName }, changes: [{ kind: 'save_schematic', documentUuid: snap.document.uuid, project: snap.project.friendlyName, note: '原地保存当前原理图文档（会覆盖该文档当前已保存版本）。' }], warnings: ['保存会写回当前工程的原理图；不会另存副本。'] };
    };
  } else {
    fail('UNKNOWN_ACTION', `easyeda_schematic_edit 不支持 action=${action}。可用：place, wire, net_label, power_flag, move, delete, save。`);
  }

  const gate = await confirmOrPreview({ tool: 'easyeda_schematic_edit', action, args, sessionId: sessionIdInfo, build: preview });
  if (!gate.commit) return gate.response;
  const p = gate.payload;
  let code;
  if (action === 'place') {
    const lcsc = p.lcscId ? JSON.stringify(p.lcscId) : 'null';
    const uuid = JSON.stringify(p.deviceUuid), lib = JSON.stringify(p.libraryUuid ?? null);
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==1) throw new Error('当前不是原理图，已停止。');
const before=await eda.sch_PrimitiveComponent.getAll();
if(before.some(c=>c.designator===${JSON.stringify(p.designator)})) throw new Error('位号已存在，已停止。');
let dev=${lcsc}!==null ? await eda.lib_Device.getByLcscIds(${lcsc}) : await eda.lib_Device.get(${uuid},${lib}??undefined);
if(!dev) throw new Error('EDA 库中找不到指定器件，已停止。');
const c=await eda.sch_PrimitiveComponent.create(dev,${JSON.stringify(p.x)},${JSON.stringify(p.y)},undefined,${JSON.stringify(p.rotation)},${JSON.stringify(p.mirror)},true,true);
if(!c||!c.primitiveId) throw new Error('创建器件返回空。');
${WAIT}
await eda.sch_PrimitiveComponent.modify(c.primitiveId,{designator:${JSON.stringify(p.designator)}});
${WAIT}
const after=(await eda.sch_PrimitiveComponent.getAll()).find(x=>x.primitiveId===c.primitiveId);
if(!after) throw new Error('放器件后回读找不到新图元。');
if(after.designator!==${JSON.stringify(p.designator)}) throw new Error('位号回读不一致：'+after.designator);
let pins=await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId);
return {verification:{ok:true,primitiveId:after.primitiveId,designator:after.designator,x:after.x,y:after.y,rotation:after.rotation,model:after.manufacturerId,pins:(pins||[]).map(q=>({pinNumber:q.pinNumber,x:q.x,y:q.y}))}};
`;
    const res = await applyAndRead(sid, code, 'sch_place');
    return { status: 'applied', action, changes: [{ kind: 'place_schematic_component', designator: p.designator, to: { x: p.x, y: p.y, rotation: p.rotation }, part: { lcscId: p.lcscId, deviceUuid: p.deviceUuid, model: p.candidate.model, value: p.candidate.attributes?.Value ?? null, footprint: p.candidate.footprintName } }], verification: res.verification };
  }
  if (action === 'wire') {
    const before = await readActive(sid, { maxItems: 500 });
    isSchematic(before);
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==1) throw new Error('当前不是原理图，已停止。');
const before=await eda.sch_PrimitiveWire.getAll();
const r=await eda.sch_PrimitiveWire.create(${JSON.stringify(p.points)},${p.net ? JSON.stringify(p.net) : 'undefined'});
${WAIT}
const after=await eda.sch_PrimitiveWire.getAll();
if(JSON.stringify(before)===JSON.stringify(after)) throw new Error('创建导线后回读没有变化。');
return {verification:{ok:true,wireCountBefore:before.length,wireCountAfter:after.length,wires:after.map(w=>({primitiveId:w.primitiveId,net:w.net||null,line:w.line})),returned:r?{primitiveId:r.primitiveId,net:r.net||null,line:r.line}:null}};
`;
    const res = await applyAndRead(sid, code, 'sch_wire');
    return { status: 'applied', action, changes: [{ kind: 'create_schematic_wire', net: p.net ?? '(auto)', points: p.points }], verification: res.verification };
  }
  if (action === 'net_label') {
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==1) throw new Error('当前不是原理图，已停止。');
${PAGE_LOOKUP}
const wiresBefore=await eda.sch_PrimitiveWire.getAll();
const host=wiresBefore.find(w=>w.primitiveId===${JSON.stringify(p.hostWireId)});
if(!host) throw new Error('目标导线不存在，已停止。');
if(host.net && host.net!==${JSON.stringify(p.net)}) throw new Error('目标导线网络已变化，已停止。');
const r=await eda.sch_SourcePrimitiveAttribute.addNetLabel({projectId:proj.uuid,schematicName,pageName,net:${JSON.stringify(p.net)},x:${JSON.stringify(p.x)},y:${JSON.stringify(p.y)}});
if(!r||r.ok!==true) throw new Error('addNetLabel 失败：'+JSON.stringify(r));
${WAIT}
const attrs=await eda.sch_PrimitiveAttribute.getAll();
const hit=attrs.find(a=>a.key==='Name'&&a.value===${JSON.stringify(p.net)}&&a.parentPrimitiveId===host.primitiveId);
if(!hit) throw new Error('添加标签后回读不到 Name 属性。');
return {verification:{ok:true,primitiveId:hit.primitiveId,parentPrimitiveId:hit.parentPrimitiveId,net:hit.value,x:hit.x,y:hit.y,rotation:hit.rotation,sourceResult:r}};
`;
    const res = await applyAndRead(sid, code, 'sch_netlabel');
    return { status: 'applied', action, changes: [{ kind: 'add_net_label', net: p.net, x: p.x, y: p.y, rotation: p.rotation, hostWireId: p.hostWireId }], verification: res.verification };
  }
  if (action === 'power_flag') {
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==1) throw new Error('当前不是原理图，已停止。');
const before=await eda.sch_PrimitiveComponent.getAll(); const n=before.length;
const c=await eda.sch_PrimitiveComponent.createNetFlag(${JSON.stringify(p.identification)},${JSON.stringify(p.net)},${JSON.stringify(p.x)},${JSON.stringify(p.y)},${JSON.stringify(p.rotation)},${JSON.stringify(p.mirror)});
if(!c||!c.primitiveId) throw new Error('创建电源/地标识返回空。');
${WAIT}
const after=await eda.sch_PrimitiveComponent.getAll();
const got=after.find(x=>x.primitiveId===c.primitiveId);
if(!got||after.length<=n) throw new Error('创建电源/地标识后回读未增加。');
return {verification:{ok:true,primitiveId:got.primitiveId,kind:got.componentType,net:got.net||null,x:got.x,y:got.y,rotation:got.rotation,before:n,after:after.length}};
`;
    const res = await applyAndRead(sid, code, 'sch_flag');
    return { status: 'applied', action, changes: [{ kind: 'create_power_flag', flag: p.identification, net: p.net, x: p.x, y: p.y, rotation: p.rotation }], verification: res.verification };
  }
  if (action === 'move') {
    const ops = p;
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==1) throw new Error('当前不是原理图，已停止。');
const ops=${JSON.stringify(ops)};
for (const o of ops) {
  const c=await eda.sch_PrimitiveComponent.get(o.primitiveId); if(!c) throw new Error('找不到器件 '+o.designator);
  await eda.sch_PrimitiveComponent.modify(o.primitiveId,{x:o.to.x,y:o.to.y});
  await new Promise(r=>setTimeout(r,350));
}
${WAIT}
const all=await eda.sch_PrimitiveComponent.getAll();
const got=[];
for (const o of ops){ const c=all.find(v=>v.primitiveId===o.primitiveId); if(!c) throw new Error('移动后找不到 '+o.designator); if(Math.abs(c.x-o.to.x)>0.1||Math.abs(c.y-o.to.y)>0.1) throw new Error('移动回读偏差 '+o.designator+': ('+c.x+','+c.y+')'); got.push({designator:c.designator,primitiveId:c.primitiveId,x:c.x,y:c.y}); }
return {verification:{ok:true,components:got}};
`;
    const res = await applyAndRead(sid, code, 'sch_move');
    return { status: 'applied', action, changes: ops.map((o) => ({ kind: 'move_schematic_component', designator: o.designator, primitiveId: o.primitiveId, from: o.from, to: o.to })), verification: res.verification };
  }
  if (action === 'delete') {
    if (p.kind === 'net_label') {
      code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==1) throw new Error('当前不是原理图，已停止。');
${PAGE_LOOKUP}
const ids=${JSON.stringify(p.ids)};
const before=await eda.sch_PrimitiveAttribute.getAll();
const targets=before.filter(a=>ids.includes(a.primitiveId));
if(targets.length!==ids.length) throw new Error('部分网络标签已不存在，已停止，未做全部删除。');
for (const a of targets) { const r=await eda.sch_SourcePrimitiveAttribute.removeNetLabel({projectId:proj.uuid,schematicName,pageName,primitiveId:a.primitiveId}); if(!r||r.ok!==true) throw new Error('removeNetLabel 失败：'+JSON.stringify(r)); }
${WAIT}
const after=await eda.sch_PrimitiveAttribute.getAll();
const still=ids.filter(id=>after.some(a=>a.primitiveId===id));
if(still.length) throw new Error('删除后仍读到标签：'+still.join(','));
return {verification:{ok:true,kind:'net_label',removed:ids,remainingAttributes:after.length}};
`;
    } else {
      const api = p.kind === 'wire' ? 'eda.sch_PrimitiveWire' : 'eda.sch_PrimitiveComponent';
      code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==1) throw new Error('当前不是原理图，已停止。');
const api=${api}; const ids=${JSON.stringify(p.ids)};
const before=await api.getAll(); if(ids.some(id=>!before.some(x=>x.primitiveId===id))) throw new Error('部分目标已不存在，已停止。');
const r=await api.delete(ids); ${WAIT}
const after=await api.getAll(); const still=ids.filter(id=>after.some(x=>x.primitiveId===id));
if(still.length) throw new Error('删除后仍读到图元：'+still.join(','));
return {verification:{ok:true,kind:${JSON.stringify(p.kind)},removed:ids,beforeCount:before.length,afterCount:after.length,apiResult:r}};
`;
    }
    const res = await applyAndRead(sid, code, 'sch_delete');
    return { status: 'applied', action, changes: p.labels.map((label, i) => ({ kind: 'delete_schematic_' + p.kind, primitiveId: p.ids[i], target: label })), verification: res.verification };
  }
  if (action === 'save') {
    code = `
const ci=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(ci.documentType!==1) throw new Error('当前不是原理图，已停止。');
const r=await eda.sch_Document.save(); if(r!==true) throw new Error('sch_Document.save() 返回 '+String(r));
await new Promise(r=>setTimeout(r,700));
const again=await eda.dmt_SelectControl.getCurrentDocumentInfo();
return {verification:{ok:true,saved:true,documentUuid:again.uuid,active:true}};
`;
    const res = await applyAndRead(sid, code, 'sch_save', 60000);
    return { status: 'applied', action, changes: [{ kind: 'save_schematic', documentUuid: p.documentUuid, project: p.project }], verification: res.verification };
  }
  fail('UNREACHABLE', '未知原理图动作。');
}

export async function schematicVerify(sessionId, { action, strict = true, ui = true, format = 'json' }) {
  const snap = await readActive(sessionId, { maxItems: 500 });
  isSchematic(snap);
  if (action === 'drc') {
    const raw = await invokeEda(sessionId, `
let shown=null,shownError=null; try{ shown=await eda.sch_Drc.check(${JSON.stringify(strict)},${JSON.stringify(ui)},true);}catch(e){shownError=String(e)}
let detailed=null,detailedError=null; try{ if(typeof eda.sch_Drc.checkDetailed==='function') detailed=await eda.sch_Drc.checkDetailed({strict:${JSON.stringify(strict)}}); }catch(e){detailedError=String(e)}
return {passed:Array.isArray(shown)?shown.length===0:shown===true,items:Array.isArray(shown)?shown.slice(0,100):null,shownError,detailed,detailedError};
`, { label: 'sch_drc', timeoutMs: 45000 });
    const items = raw.items || [];
    const severe = items.filter((x) => !['warn', 'warning', 'info'].includes(String(x.type).toLowerCase())).length;
    const warnings = items.filter((x) => ['warn', 'warning'].includes(String(x.type).toLowerCase())).length;
    // EDA returns warnings as items even with strict=false. In non-strict mode
    // warnings remain visible but do not make the check fail; errors always do.
    return { document: snap.document, project: snap.project, kind: 'erc', strict, passed: raw.passed || (!strict && severe === 0 && warnings === items.length), errorCount: severe, warningCount: warnings, items, detailedError: raw.detailedError || raw.shownError || null };
  }
  if (action === 'netlist') {
    const raw = await invokeEda(sessionId, `
let text=''; try{text=await eda.sch_Netlist.getNetlist();}catch(e){text='';}
let parsed=null; try{parsed=JSON.parse(text);}catch{}
return {textLength:text.length,parsed};
`, { label: 'sch_netlist', timeoutMs: 45000 });
    return { document: snap.document, project: snap.project, kind: 'netlist', textLength: raw.textLength, netlist: raw.parsed, note: raw.parsed ? 'This is eda.sch_Netlist.getNetlist() text parsed as JSON; pinInfoMap/nets are editor output.' : 'Netlist unavailable/empty or not JSON. Confirm ERC/import first.' };
  }
  if (action === 'bom') {
    const raw = await invokeEda(sessionId, `
const f=await eda.sch_ManufactureData.getBomFile('dsh-easyeda-bom-'+Date.now(),'csv');
if(!f)return null; const ab=new Uint8Array(await f.arrayBuffer());
const utf16 = ab.length>=2 && ab[0]===255 && ab[1]===254;
const text=new TextDecoder(utf16?'utf-16le':'utf-8').decode(ab);
return {name:f.name,type:f.type,size:f.size,text};
`, { label: 'sch_bom', timeoutMs: 60000 });
    return { document: snap.document, project: snap.project, kind: 'bom', bom: raw };
  }
  fail('UNKNOWN_VERIFY_ACTION', 'easyeda_schematic_verify 的 action 只能是 drc / netlist / bom。');
}
