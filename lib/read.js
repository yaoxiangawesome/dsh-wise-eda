import { invokeEda } from './cli.js';

/** Read-only, normalized snapshot of the active editor document. */
export async function readActive(sessionId, { maxItems = 100 } = {}) {
  const limit = Math.max(1, Math.min(1000, Number(maxItems) || 100));
  const source = `
const d = await eda.dmt_SelectControl.getCurrentDocumentInfo();
const p = await eda.dmt_Project.getCurrentProjectInfo();
const limit = ${JSON.stringify(limit)};
const out = {
  project: { uuid: p?.uuid ?? d?.parentProjectUuid ?? null, friendlyName: p?.friendlyName ?? null },
  document: { type: d?.documentType ?? null, uuid: d?.uuid ?? null, tabId: d?.tabId ?? null },
  truncated: false
};
if (d.documentType === 1) {
  out.document.kind = 'schematic';
  out.document.unit = '0.01 inch (schematic canvas units)';
  const allRaw = await eda.sch_PrimitiveComponent.getAll();
  const all = allRaw.filter(c => c && c.componentType === 'part' && c.designator);
  const flags = allRaw.filter(c => c && c.componentType === 'netflag');
  out.counts = { components: all.length };
  out.powerFlags = flags.map(c => ({ primitiveId: c.primitiveId, kind: c.componentType, net: c.net || null, name: c.name ?? null, x: c.x, y: c.y, rotation: c.rotation }));
  out.truncated = all.length > limit;
  out.components = [];
  for (const c of all.slice(0, limit)) {
    let pins = [];
    try { pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId); } catch { /* non-part */ }
    out.components.push({
      primitiveId: c.primitiveId, kind: c.componentType, designator: c.designator || null,
      name: c.name ?? null, model: c.manufacturerId ?? null,
      value: c.otherProperty?.Value ?? c.otherProperty?.value ?? null,
      footprint: typeof c.footprint === 'string' ? c.footprint : (c.footprint?.name ?? null),
      manufacturer: c.manufacturer ?? null, supplierId: c.supplierId ?? null,
      x: c.x, y: c.y, rotation: c.rotation, mirror: c.mirror,
      addIntoBom: c.addIntoBom, addIntoPcb: c.addIntoPcb,
      pins: (pins || []).map(q => ({ pinNumber: q.pinNumber, pinName: q.pinName, x: q.x, y: q.y, primitiveId: q.primitiveId, noConnected: q.noConnected }))
    });
  }
  const wires = await eda.sch_PrimitiveWire.getAll();
  const attrs = await eda.sch_PrimitiveAttribute.getAll();
  const wireIds = new Set(wires.map(w => w.primitiveId));
  out.wires = wires.slice(0, limit).map(w => ({ primitiveId: w.primitiveId, net: w.net || null, line: w.line, lineWidth: w.lineWidth ?? null }));
  out.wireCount = wires.length;
  out.netLabels = attrs.filter(a => a.key === 'Name' && a.value && wireIds.has(a.parentPrimitiveId)).map(a => ({ primitiveId: a.primitiveId, parentPrimitiveId: a.parentPrimitiveId, net: a.value, x: a.x, y: a.y, rotation: a.rotation }));
  out.truncated = out.truncated || wires.length > limit;
} else if (d.documentType === 3) {
  out.document.kind = 'pcb';
  out.document.unit = 'mil (PCB canvas units)';
  const allRaw = await eda.pcb_PrimitiveComponent.getAll();
  out.counts = { components: allRaw.length };
  out.truncated = allRaw.length > limit;
  out.components = [];
  for (const c of allRaw.slice(0, limit)) {
    let pins = [];
    try { pins = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId); } catch { /* ignore */ }
    out.components.push({
      primitiveId: c.primitiveId, designator: c.designator ?? null,
      footprint: typeof c.footprint === 'string' ? c.footprint : (c.footprint?.name ?? null),
      model: c.manufacturerId ?? null, value: c.otherProperty?.Value ?? null,
      layer: c.layer, x: c.x, y: c.y, rotation: c.rotation, primitiveLock: c.primitiveLock,
      pins: (pins || []).map(q => ({ padNumber: q.padNumber, net: q.net || null, x: q.x, y: q.y, layer: q.layer, primitiveId: q.primitiveId }))
    });
  }
  const lines = await eda.pcb_PrimitiveLine.getAll();
  out.tracks = lines.slice(0, limit).map(l => ({ primitiveId: l.primitiveId, net: l.net || null, layer: l.layer, startX: l.startX, startY: l.startY, endX: l.endX, endY: l.endY, lineWidth: l.lineWidth }));
  out.trackCount = lines.length;
  let vias = [];
  try { vias = await eda.pcb_PrimitiveVia.getAll(); } catch (e) { out.viasError = String(e); }
  out.vias = vias.slice(0, limit);
  let pours = [];
  try { pours = await eda.pcb_PrimitivePour.getAll(); } catch (e) { out.poursError = String(e); }
  out.pours = pours.slice(0, limit);
  let outlines = [];
  try { outlines = (await eda.pcb_PrimitivePolyline.getAll()).filter(x => Number(x.layer) === 11); } catch (e) { out.outlinesError = String(e); }
  out.boardOutlines = outlines.slice(0, limit);
  try { out.nets = await eda.pcb_Net.getAllNetsName(); } catch (e) { out.netsError = String(e); }
  out.truncated = out.truncated || lines.length > limit || vias.length > limit || pours.length > limit || outlines.length > limit;
} else {
  out.document.kind = 'other';
  out.note = '当前是受支持的原理图/PCB之外的文档类型。请只切到实际工程里的原理图或 PCB 标签。';
}
return out;
`;
  return invokeEda(sessionId, source, { label: 'read', timeoutMs: 30000 });
}
