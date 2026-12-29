/**
 * Writing in the List view: each edit changes the web the list is read from,
 * as one undo step. A line is a Thing in a web; indenting a line moves its
 * Thing into the web of the line above it, outdenting moves it back out, after
 * the line it was under. The web's list order (`graph.listOrder`) is written
 * with every edit, so the list keeps the order it was given.
 */
import { v4 as uuidv4 } from 'uuid';
import useGraphStore from '../../../../store/graphStore.js';
import { listGraphIdOf, orderedInstanceIds, LIST_MAX_DEPTH } from './listRows.js';

const LINE_GAP = 170; // between Things placed from the list, in the web's own canvas

const store = () => useGraphStore.getState();

function inTransaction(label, fn) {
  const s = store();
  return typeof s.withHistoryTransaction === 'function' ? s.withHistoryTransaction(label, fn) : fn();
}

/** The web a Thing's list is made of, made now if it has none. */
function ensureListGraph(prototypeId) {
  const existing = listGraphIdOf(store(), prototypeId);
  if (existing) return existing;
  return store().createAndAssignGraphDefinitionWithoutActivation(prototypeId);
}

/** Where a new Thing goes in a web: under what is there, so the web reads like the list. */
function placeBelow(graph) {
  let minX = Infinity;
  let maxY = -Infinity;
  graph?.instances?.forEach((inst) => {
    minX = Math.min(minX, inst.x ?? 0);
    maxY = Math.max(maxY, inst.y ?? 0);
  });
  if (!Number.isFinite(minX)) return { x: 0, y: 0 };
  return { x: minX, y: maxY + LINE_GAP };
}

/** The web's order with `instanceId` put after `afterInstanceId` (or at the end, when null). */
function orderWith(graph, instanceId, afterInstanceId) {
  const order = orderedInstanceIds(graph).filter((id) => id !== instanceId);
  const at = afterInstanceId ? order.indexOf(afterInstanceId) : -1;
  if (at === -1) order.push(instanceId);
  else order.splice(at + 1, 0, instanceId);
  return order;
}

function writeOrder(graphId, order) {
  store().updateGraph(graphId, (g) => { g.listOrder = order; });
}

/** Whether a Thing in a web has connections there (moving it would lose them). */
export function hasConnections(state, instanceId) {
  for (const edge of state.edges?.values() || []) {
    if (edge?.sourceId === instanceId || edge?.destinationId === instanceId) return true;
  }
  return false;
}

/**
 * Add a line: a new Thing named `name` in `parentPrototypeId`'s web (made if it
 * has none), after `afterInstanceId` (at the end when null). Returns
 * { graphId, instanceId, prototypeId }, or null for an empty name.
 */
export function addListLine(parentPrototypeId, name, afterInstanceId = null, { color = 'maroon' } = {}) {
  const text = String(name || '').trim();
  if (!text || !store().nodePrototypes.has(parentPrototypeId)) return null;
  return inTransaction(`Added ${text}`, () => {
    const graphId = ensureListGraph(parentPrototypeId);
    if (!graphId) return null;
    const prototypeId = uuidv4();
    const instanceId = uuidv4();
    store().addNodePrototype({
      id: prototypeId,
      name: text,
      description: '',
      color,
      definitionGraphIds: [],
      typeNodeId: 'base-thing-prototype',
    });
    const graph = store().graphs.get(graphId);
    store().addNodeInstance(graphId, prototypeId, placeBelow(graph), instanceId);
    writeOrder(graphId, orderWith(store().graphs.get(graphId), instanceId, afterInstanceId));
    return { graphId, instanceId, prototypeId };
  });
}

/** Rename a line's Thing (it is the same Thing everywhere it stands). */
export function renameListLine(prototypeId, name) {
  const text = String(name || '').trim();
  const proto = store().nodePrototypes.get(prototypeId);
  if (!text || !proto || proto.name === text) return false;
  store().updateNodePrototype(prototypeId, (p) => { p.name = text; });
  return true;
}

/** Take a line's Thing out of that web (the Thing itself stays in the universe). */
export function removeListLine(row) {
  const graph = store().graphs.get(row.graphId);
  if (!graph?.instances?.has(row.instanceId)) return false;
  inTransaction(`Removed ${row.name || 'a line'}`, () => {
    const order = orderedInstanceIds(graph).filter((id) => id !== row.instanceId);
    store().removeNodeInstance(row.graphId, row.instanceId);
    writeOrder(row.graphId, order);
  });
  return true;
}

/** Move a line up or down among the lines of its own web. */
export function reorderListLine(row, delta) {
  const graph = store().graphs.get(row.graphId);
  const order = orderedInstanceIds(graph);
  const from = order.indexOf(row.instanceId);
  const to = from + delta;
  if (from === -1 || to < 0 || to >= order.length) return false;
  order.splice(from, 1);
  order.splice(to, 0, row.instanceId);
  inTransaction(`Moved ${row.name || 'a line'}`, () => writeOrder(row.graphId, order));
  return true;
}

/**
 * Move a line's Thing into another web: `toPrototypeId`'s (made if it has none),
 * after `afterInstanceId` there. A Thing with connections in its web, or one
 * that stands for a Thing-group there, stays put (moving it would lose them):
 * returns { moved: false, reason }. Otherwise { moved: true, graphId, instanceId }.
 */
export function moveListLine(row, toPrototypeId, afterInstanceId = null) {
  const state = store();
  const graph = state.graphs.get(row.graphId);
  const inst = graph?.instances?.get(row.instanceId);
  if (!inst || !state.nodePrototypes.has(toPrototypeId)) return { moved: false, reason: 'missing' };
  if (inst.isGroupAnchor) return { moved: false, reason: 'group' };
  if (hasConnections(state, row.instanceId)) return { moved: false, reason: 'connections' };
  if (toPrototypeId === inst.prototypeId) return { moved: false, reason: 'itself' };
  return inTransaction(`Moved ${row.name || 'a line'}`, () => {
    const toGraphId = ensureListGraph(toPrototypeId);
    if (!toGraphId || toGraphId === row.graphId) return { moved: false, reason: 'same' };
    const instanceId = uuidv4();
    const oldOrder = orderedInstanceIds(graph).filter((id) => id !== row.instanceId);
    store().addNodeInstance(toGraphId, inst.prototypeId, placeBelow(store().graphs.get(toGraphId)), instanceId);
    // The placement keeps how it was shown and how it was written.
    const keep = {};
    for (const field of ['view', 'labels', 'sizeMul']) if (inst[field] !== undefined) keep[field] = inst[field];
    if (Object.keys(keep).length) {
      store().updateNodeInstance(toGraphId, instanceId, (i) => { Object.assign(i, structuredCloneSafe(keep)); });
    }
    store().removeNodeInstance(row.graphId, row.instanceId);
    writeOrder(row.graphId, oldOrder);
    writeOrder(toGraphId, orderWith(store().graphs.get(toGraphId), instanceId, afterInstanceId));
    return { moved: true, graphId: toGraphId, instanceId };
  });
}

function structuredCloneSafe(value) {
  try { return structuredClone(value); } catch { return JSON.parse(JSON.stringify(value)); }
}

/**
 * Where a line goes when it is indented: into the web of the line above it in
 * the same web. Null when it is the first line there.
 */
export function indentTarget(rows, index) {
  const row = rows[index];
  if (!row) return null;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (rows[i].depth < row.depth) return null;
    if (rows[i].depth === row.depth && rows[i].graphId === row.graphId) {
      // The new parent; the line goes at the end of its web.
      return { parentPrototypeId: rows[i].prototypeId, afterInstanceId: null };
    }
  }
  return null;
}

/**
 * Where a line goes when it is outdented: into the web the line it is under
 * stands in, right after that line. Null at the top level.
 */
export function outdentTarget(rows, index, listPrototypeId) {
  const row = rows[index];
  if (!row || row.depth === 0) return null;
  const parent = parentRowOf(rows, index);
  if (!parent) return null;
  const grand = parent.depth === 0 ? null : parentRowOf(rows, rows.indexOf(parent));
  return { parentPrototypeId: grand ? grand.prototypeId : listPrototypeId, afterInstanceId: parent.instanceId };
}

/** The line a line is under (the nearest one above it, one level up), or null. */
export function parentRowOf(rows, index) {
  const row = rows[index];
  if (!row) return null;
  for (let i = index - 1; i >= 0; i -= 1) if (rows[i].depth === row.depth - 1) return rows[i];
  return null;
}

/** Where a draft line sits among the rows: the index it is drawn at. */
export function draftIndex(rows, draft, listPrototypeId) {
  if (!draft) return rows.length;
  const endOfSubtree = (i) => {
    let j = i + 1;
    while (j < rows.length && rows[j].depth > rows[i].depth) j += 1;
    return j;
  };
  if (draft.afterInstanceId) {
    const i = rows.findIndex((r) => r.instanceId === draft.afterInstanceId && r.depth === draft.depth);
    if (i !== -1) return endOfSubtree(i);
  }
  if (draft.parentPrototypeId === listPrototypeId) return rows.length;
  const p = rows.findIndex((r) => r.prototypeId === draft.parentPrototypeId && r.depth === draft.depth - 1);
  return p === -1 ? rows.length : endOfSubtree(p);
}

/** The draft moved one level in (under the line above it) or out, or null when it can't go. */
export function nudgeDraft(rows, draft, listPrototypeId, direction) {
  const at = draftIndex(rows, draft, listPrototypeId);
  if (direction > 0) {
    if (draft.depth + 1 >= LIST_MAX_DEPTH) return null;
    for (let i = at - 1; i >= 0; i -= 1) {
      if (rows[i].depth < draft.depth) return null;
      if (rows[i].depth === draft.depth) {
        return { parentPrototypeId: rows[i].prototypeId, afterInstanceId: null, depth: draft.depth + 1 };
      }
    }
    return null;
  }
  if (draft.depth === 0) return null;
  for (let i = at - 1; i >= 0; i -= 1) {
    if (rows[i].depth === draft.depth - 1) {
      const grand = rows[i].depth === 0 ? null : parentRowOf(rows, i);
      return { parentPrototypeId: grand ? grand.prototypeId : listPrototypeId, afterInstanceId: rows[i].instanceId, depth: draft.depth - 1 };
    }
  }
  return null;
}

