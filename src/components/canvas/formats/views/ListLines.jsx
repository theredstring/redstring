/**
 * The List view's lines. Unselected, they are an outline to scan. With the
 * node selected (on its own), they are an outline to write in:
 *  - each line's text is its Thing's name: edit it to rename the Thing, clear
 *    it to take the Thing out of this web;
 *  - Enter starts a new line under it, and typing there adds a Thing;
 *  - Tab puts a line into the web of the line above it, Shift+Tab back out;
 *  - Alt+Up and Alt+Down move a line among its neighbours, Up and Down move
 *    between lines, Escape lets go.
 * Every edit is one undo step in the web itself (listEdits.js).
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { showNotice } from '../../../shared/appDialogs.js';
import { useTheme } from '../../../../hooks/useTheme.js';
import { getTextColor } from '../../../../utils/colorUtils.js';
import { isValidColor } from '../../../../ai/palettes.js';
import { NODE_DEFAULT_COLOR } from '../../../../constants.js';
import {
  addListLine, renameListLine, removeListLine, reorderListLine, moveListLine,
  indentTarget, outdentTarget, parentRowOf, draftIndex, nudgeDraft,
} from './listEdits.js';

const stop = (e) => e.stopPropagation();
const STOP_INPUT = { onMouseDown: stop, onPointerDown: stop, onPointerUp: stop, onTouchStart: stop, onTouchEnd: stop, onClick: stop, onDoubleClick: stop, onContextMenu: stop };

const MOVE_REFUSED = {
  connections: 'It has connections in this web, and moving it would remove them. Move it on the canvas instead.',
  group: 'It stands for a Thing-group in this web, so it stays where it is.',
};

/**
 * One line, drawn as a bar shaped like a small node: the Thing's color, a
 * node's rounding for its height, its name in the color that reads on it.
 * Every edge is drawn inside the bar (inset), so nothing of it is clipped.
 */
function Bar({ layout, fill, ink, quiet = false, children }) {
  const edge = Math.max(1.5, layout.bodyPx * 0.08);
  return (
    <div
      className={`node-view-bar${quiet ? ' node-view-bar-quiet' : ''}`}
      style={{
        height: layout.barH,
        borderRadius: layout.barRadius,
        padding: `0 ${layout.barPad}px`,
        background: quiet ? 'transparent' : fill,
        color: quiet ? undefined : ink,
        '--bar-edge': `${edge}px`,
        '--bar-focus': `${Math.max(2.5, layout.bodyPx * 0.15)}px`,
      }}
    >
      {children}
    </div>
  );
}

function RowInput({ row, index, onKey, autoFocus }) {
  const [text, setText] = useState(row.name);
  const original = useRef(row.name);
  useEffect(() => { setText(row.name); original.current = row.name; }, [row.name]);
  const commit = () => {
    if (text.trim() === original.current) return;
    if (!text.trim()) removeListLine(row);
    else renameListLine(row.prototypeId, text);
  };
  return (
    <input
      {...STOP_INPUT}
      data-row-index={index}
      data-row-key={row.key}
      value={text}
      autoFocus={autoFocus}
      aria-label={`Line: ${row.name}`}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => onKey(e, { row, index, text, setText, commit, revert: () => setText(original.current) })}
    />
  );
}

function DraftInput({ index, onKey, autoFocus, placeholder }) {
  const [text, setText] = useState('');
  return (
    <input
      {...STOP_INPUT}
      data-row-index={index}
      data-row-key="draft"
      value={text}
      autoFocus={autoFocus}
      placeholder={placeholder}
      aria-label="New line"
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => onKey(e, { text, setText })}
    />
  );
}

export default function ListLines({
  listPrototypeId, rows, truncated, x, y, width, layout, color, editable,
}) {
  const containerRef = useRef(null);
  const theme = useTheme();
  // The line being written: { parentPrototypeId, afterInstanceId, depth }. With
  // none, the last line is the one that adds to the end.
  const [draft, setDraft] = useState(null);
  const [focusKey, setFocusKey] = useState(null);
  const endDraft = { parentPrototypeId: listPrototypeId, afterInstanceId: null, depth: 0 };
  const activeDraft = editable ? (draft || null) : null;

  useEffect(() => { if (!editable) { setDraft(null); setFocusKey(null); } }, [editable]);

  // After an edit that re-made a line (indent, outdent, a new line), put the caret back on it.
  useLayoutEffect(() => {
    if (!focusKey || !containerRef.current) return;
    const el = containerRef.current.querySelector(`[data-row-key="${focusKey}"]`);
    if (el) { el.focus(); setFocusKey(null); }
  }, [focusKey, rows]);

  const focusIndex = (i) => {
    const el = containerRef.current?.querySelector(`[data-row-index="${i}"]`);
    if (el) el.focus();
  };

  const refused = (result) => {
    if (result?.moved || !MOVE_REFUSED[result?.reason]) return;
    showNotice({ title: 'That line stays where it is', message: MOVE_REFUSED[result.reason] });
  };

  const onRowKey = (e, { row, index, text, commit, revert }) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
      if (text.trim()) setDraft({ parentPrototypeId: parentOf(index), afterInstanceId: row.instanceId, depth: row.depth });
    } else if (e.key === 'Escape') {
      e.preventDefault();
      revert();
      e.currentTarget.blur();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      commit();
      const target = e.shiftKey ? outdentTarget(rows, index, listPrototypeId) : indentTarget(rows, index);
      if (!target) return;
      const result = moveListLine(row, target.parentPrototypeId, target.afterInstanceId);
      refused(result);
      if (result?.moved) setFocusKey(`${result.graphId}:${result.instanceId}`);
    } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      commit();
      if (reorderListLine(row, e.key === 'ArrowUp' ? -1 : 1)) setFocusKey(row.key);
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      focusIndex(index + (e.key === 'ArrowUp' ? -1 : 1));
    }
  };

  const parentOf = (index) => {
    const p = parentRowOf(rows, index);
    return p ? p.prototypeId : listPrototypeId;
  };

  const onDraftKey = (current) => (e, { text, setText }) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      const added = addListLine(current.parentPrototypeId, text, current.afterInstanceId);
      if (!added) return;
      setText('');
      // Keep writing: the next line goes after the one just added.
      setDraft({ parentPrototypeId: current.parentPrototypeId, afterInstanceId: added.instanceId, depth: current.depth });
      setFocusKey('draft');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setText('');
      setDraft(null);
      e.currentTarget.blur();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const next = nudgeDraft(rows, current, listPrototypeId, e.shiftKey ? -1 : 1);
      if (next) { setDraft(next); setFocusKey('draft'); }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focusIndex(draftIndex(rows, current, listPrototypeId) - 1);
    } else if (e.key === 'Backspace' && !text && draft) {
      e.preventDefault();
      setDraft(null);
    }
  };

  const rowStyle = (depth) => ({
    height: layout.rowLH,
    paddingLeft: depth * layout.indent,
    paddingTop: layout.barGap / 2,
    paddingBottom: layout.barGap / 2,
  });
  const fillOf = (c) => (isValidColor(c) ? c : NODE_DEFAULT_COLOR);
  const lines = [];
  const current = activeDraft || endDraft;
  const at = draftIndex(rows, current, listPrototypeId);

  const draftLine = (
    <div key="draft" className="node-view-row" style={rowStyle(current.depth)}>
      <Bar layout={layout} quiet>
        {editable ? (
          <DraftInput
            key={`${current.parentPrototypeId}|${current.afterInstanceId}|${current.depth}`}
            index={at}
            onKey={onDraftKey(current)}
            autoFocus={!!activeDraft}
            placeholder={rows.length ? 'Add a line' : 'Write its first part'}
          />
        ) : (
          <span className="node-view-row-text node-view-add">{rows.length ? '+ Add a line' : '+ Write what it is made of'}</span>
        )}
      </Bar>
    </div>
  );

  rows.forEach((row, i) => {
    if (i === at) lines.push(draftLine);
    const index = i < at ? i : i + 1;
    const fill = fillOf(row.color);
    lines.push(
      <div key={row.key} className="node-view-row" style={rowStyle(row.depth)}>
        <Bar layout={layout} fill={fill} ink={getTextColor(fill, theme.darkMode)}>
          {editable
            ? <RowInput row={row} index={index} onKey={onRowKey} />
            : <span className="node-view-row-text">{row.name}</span>}
        </Bar>
      </div>,
    );
  });
  if (at >= rows.length) lines.push(draftLine);
  if (truncated > 0) {
    lines.push(
      <div key="more" className="node-view-row node-view-add" style={rowStyle(0)}>
        <span className="node-view-row-text">{`+${truncated} more in its web`}</span>
      </div>,
    );
  }

  return (
    <foreignObject
      x={x}
      y={y}
      width={width}
      height={layout.lines * layout.rowLH}
      style={{ overflow: 'hidden', pointerEvents: editable ? 'auto' : 'none' }}
    >
      <div
        ref={containerRef}
        className="node-view-list"
        style={{
          fontSize: layout.bodyPx,
          lineHeight: `${layout.barH}px`,
          color,
          '--list-ink': color,
          userSelect: editable ? 'text' : 'none',
          pointerEvents: editable ? 'auto' : 'none',
        }}
      >
        {lines}
      </div>
    </foreignObject>
  );
}
