/**
 * The List view's rows: a Thing's definition web as an outline.
 *
 * Each row is a Thing in the web; a Thing's own web comes under it, indented.
 * The order is the web's own list order (`graph.listOrder`, saved), then any
 * Thing not in it yet, in reading order (top to bottom, left to right), so a
 * Thing added on the canvas comes at the end and the order the list was given
 * is kept. Read from the store each time: the list can't disagree with the web.
 */

/** How deep the outline goes, and how many rows it shows, before it stops. */
export const LIST_MAX_DEPTH = 4;
export const LIST_MAX_ROWS = 40;

/** The web a Thing's list is made of: its first definition that exists, or null. */
export function listGraphIdOf(state, prototypeId) {
  const proto = state?.nodePrototypes?.get(prototypeId);
  const ids = proto?.definitionGraphIds || [];
  return ids.find((id) => state.graphs?.has(id)) || null;
}

/** A web's Things in list order: its saved order first, then the rest in reading order. */
export function orderedInstanceIds(graph) {
  if (!graph?.instances) return [];
  const present = graph.instances;
  const saved = (Array.isArray(graph.listOrder) ? graph.listOrder : []).filter((id) => present.has(id));
  const seen = new Set(saved);
  const rest = [];
  present.forEach((inst, id) => { if (!seen.has(id)) rest.push(inst); });
  rest.sort((a, b) => (a.y ?? 0) - (b.y ?? 0) || (a.x ?? 0) - (b.x ?? 0));
  return [...saved, ...rest.map((inst) => inst.id)];
}

/**
 * The rows of a Thing's list: { key, graphId, instanceId, prototypeId, name,
 * color, depth, hasWeb }, depth 0 for the Things of its own web. A Thing that
 * is already on the way down (a web that contains itself) isn't opened again.
 * `truncated` counts the rows past LIST_MAX_ROWS.
 */
export function listRowsOf(state, prototypeId, { maxDepth = LIST_MAX_DEPTH, maxRows = LIST_MAX_ROWS } = {}) {
  const rows = [];
  let truncated = 0;
  const walk = (protoId, depth, path) => {
    const graphId = listGraphIdOf(state, protoId);
    if (!graphId) return;
    const graph = state.graphs.get(graphId);
    for (const instanceId of orderedInstanceIds(graph)) {
      const inst = graph.instances.get(instanceId);
      const proto = state.nodePrototypes.get(inst?.prototypeId);
      if (!proto) continue;
      if (rows.length >= maxRows) { truncated += 1; continue; }
      const childWeb = listGraphIdOf(state, proto.id);
      rows.push({
        key: `${graphId}:${instanceId}`,
        graphId,
        instanceId,
        prototypeId: proto.id,
        name: proto.name || 'Untitled',
        color: proto.color || null,
        depth,
        hasWeb: !!childWeb,
      });
      if (childWeb && depth + 1 < maxDepth && !path.has(proto.id)) {
        walk(proto.id, depth + 1, new Set(path).add(proto.id));
      }
    }
  };
  walk(prototypeId, 0, new Set([prototypeId]));
  return { rows, truncated };
}

/** How many lines a Thing's list takes on the canvas: its rows, and one for "+N more". */
export function listLineCount(state, prototypeId) {
  const { rows, truncated } = listRowsOf(state, prototypeId);
  return rows.length + (truncated > 0 ? 1 : 0);
}
