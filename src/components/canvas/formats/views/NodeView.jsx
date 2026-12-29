/**
 * A node drawn in a view (views.js): Text, Image or List. It takes the same
 * input as a plain node (NodeLayer passes it Node's handlers, and its root
 * carries the instance id, so drag, select, the pie menu and connections are
 * the canvas's own), and its box is the one viewDimensions gives every other
 * part of the canvas. What it shows is read from the Thing and its web.
 */
import { memo, useMemo } from 'react';
import useGraphStore from '../../../../store/graphStore.js';
import { useTheme } from '../../../../hooks/useTheme.js';
import { getTextColor } from '../../../../utils/colorUtils.js';
import { isValidColor } from '../../../../ai/palettes.js';
import { safeImageSrc } from '../../../../utils/safeUrl.js';
import { NODE_DEFAULT_COLOR } from '../../../../constants.js';
import { listRowsOf } from './listRows.js';
import ListLines from './ListLines.jsx';
import './views.css';

function Title({ text, x, y, width, layout, color, align = 'left' }) {
  return (
    <foreignObject x={x} y={y} width={width} height={layout.titleLines * layout.titleLH} style={{ overflow: 'hidden', pointerEvents: 'none' }}>
      <div
        className="node-view-text node-view-clamp"
        style={{
          WebkitLineClamp: layout.titleLines,
          fontWeight: 'bold',
          fontSize: layout.titlePx,
          lineHeight: `${layout.titleLH}px`,
          color,
          textAlign: align,
          whiteSpace: layout.titleLines === 1 ? 'nowrap' : 'normal',
          textOverflow: 'ellipsis',
        }}
      >
        {text}
      </div>
    </foreignObject>
  );
}

function TextBody({ node, x, y, width, layout, color }) {
  const bio = String(node.description || '').trim();
  return (
    <foreignObject x={x} y={y} width={width} height={layout.bodyLines * layout.bodyLH} style={{ overflow: 'hidden', pointerEvents: 'none' }}>
      <div
        className="node-view-text node-view-clamp"
        style={{
          WebkitLineClamp: layout.bodyLines,
          fontSize: layout.bodyPx,
          lineHeight: `${layout.bodyLH}px`,
          color,
          opacity: bio ? 0.95 : 0.6,
          fontStyle: bio ? 'normal' : 'italic',
          whiteSpace: 'pre-wrap',
        }}
      >
        {bio || 'No bio yet. Add one in the panel.'}
      </div>
    </foreignObject>
  );
}

function ImageBody({ node, nodeX, nodeY, layout, clipId }) {
  const src = safeImageSrc(node.thumbnailSrc);
  const x = nodeX + layout.imageX;
  const y = nodeY + layout.imageY;
  const r = Math.max(0, layout.cornerRadius - layout.frame);
  return (
    <g style={{ pointerEvents: 'none' }}>
      <defs>
        <clipPath id={clipId}>
          <rect x={x} y={y} width={layout.imageW} height={layout.imageH} rx={r} ry={r} />
        </clipPath>
      </defs>
      {src ? (
        <image
          x={x}
          y={y}
          width={layout.imageW}
          height={layout.imageH}
          href={src}
          preserveAspectRatio="xMidYMid slice"
          clipPath={`url(#${clipId})`}
          style={{ userSelect: 'none', WebkitUserDrag: 'none' }}
        />
      ) : (
        <ImagePlaceholder x={x} y={y} w={layout.imageW} h={layout.imageH} r={r} loading={node.imageLoading} />
      )}
    </g>
  );
}

function ImagePlaceholder({ x, y, w, h, r, loading }) {
  const g = Math.max(16, Math.min(72, Math.min(w, h) * 0.22));
  const cx = x + w / 2;
  const cy = y + h / 2;
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx={r} ry={r} fill="#cfcfcf" />
      {!loading && (
        <g stroke="#9a9a9a" strokeWidth={Math.max(1.5, g * 0.075)} strokeLinecap="round" strokeLinejoin="round" fill="none">
          <rect x={cx - g / 2} y={cy - g / 2} width={g} height={g} rx={g * 0.14} />
          <path d={`M ${cx - g * 0.36} ${cy + g * 0.22} L ${cx - g * 0.08} ${cy - g * 0.1} L ${cx + g * 0.14} ${cy + g * 0.12} L ${cx + g * 0.26} ${cy + g * 0.02} L ${cx + g * 0.36} ${cy + g * 0.22} Z`} />
          <circle cx={cx + g * 0.16} cy={cy - g * 0.2} r={g * 0.075} />
        </g>
      )}
    </g>
  );
}

/** The List view's rows, live from the store (a string, so it only changes when they do). */
function useListRows(prototypeId) {
  const text = useGraphStore((s) => JSON.stringify(listRowsOf(s, prototypeId)));
  return useMemo(() => JSON.parse(text), [text]);
}

function ListBody({ node, x, y, width, layout, color, editable, graphId }) {
  const { rows, truncated } = useListRows(node.prototypeId);
  return (
    <ListLines
      listPrototypeId={node.prototypeId}
      listInstanceId={node.id}
      graphId={graphId}
      rows={rows}
      truncated={truncated}
      x={x}
      y={y}
      width={width}
      layout={layout}
      color={color}
      editable={editable}
    />
  );
}

function NodeView({
  node, view, layout, currentWidth, currentHeight, isSelected, isDragging, editable, graphId,
  onMouseDown, onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onTouchStart, onTouchMove, onTouchEnd,
  onContextMenu, idPrefix = '',
}) {
  const theme = useTheme();
  const nodeScale = useGraphStore((s) => s.textSettings?.nodeScale ?? 1) * (node.sizeMul ?? 1);
  const color = isValidColor(node.color) ? node.color : NODE_DEFAULT_COLOR;
  const ink = getTextColor(color, theme.darkMode);
  const nodeX = node.x ?? 0;
  const nodeY = node.y ?? 0;
  const pad = layout.pad;
  const inner = currentWidth - 2 * pad;
  const r = layout.cornerRadius;
  const name = node.name || 'Untitled';
  const selectionStrokeWidth = 12 * (0.6 + 0.4 * nodeScale);

  return (
    <g
      className={`node node-view node-view-${view} ${isSelected ? 'selected' : ''} ${isDragging ? 'dragging' : ''}`}
      data-instance-id={node.id}
      data-node-view={view}
      data-has-context-menu="true"
      style={isDragging ? { willChange: 'transform', cursor: 'pointer', touchAction: 'none' } : { cursor: 'pointer', touchAction: 'none' }}
      onMouseDown={(e) => onMouseDown?.(e)}
      onPointerDown={(e) => onPointerDown?.(e)}
      onPointerMove={(e) => onPointerMove?.(e)}
      onPointerUp={(e) => onPointerUp?.(e)}
      onPointerCancel={(e) => onPointerCancel?.(e)}
      onContextMenu={(e) => {
        if (e?.nativeEvent && ('touches' in e.nativeEvent || ('pointerType' in e.nativeEvent && e.nativeEvent.pointerType !== 'mouse'))) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        onContextMenu?.(e);
      }}
      onTouchStart={(e) => onTouchStart?.(e)}
      onTouchMove={(e) => onTouchMove?.(e)}
      onTouchEnd={(e) => onTouchEnd?.(e)}
      role="graphics-symbol"
      aria-label={`${name} (${view})`}
    >
      <rect
        className="node-background"
        x={nodeX + 6}
        y={nodeY + 6}
        rx={r - 6}
        ry={r - 6}
        width={currentWidth - 12}
        height={currentHeight - 12}
        fill={color}
        stroke={isSelected ? 'black' : 'none'}
        style={{ strokeWidth: selectionStrokeWidth, transition: 'fill 0.2s ease' }}
      />

      {view === 'image' ? (
        <>
          <ImageBody node={node} nodeX={nodeX} nodeY={nodeY} layout={layout} clipId={`${idPrefix}node-view-clip-${node.id}`} />
          <Title x={nodeX + pad} y={nodeY + layout.titleY} width={inner} text={name} layout={layout} color={ink} align="center" />
        </>
      ) : (
        <>
          <Title x={nodeX + pad} y={nodeY + layout.titleY} width={inner} text={name} layout={layout} color={ink} />
          {view === 'text' && (
            <TextBody node={node} x={nodeX + pad} y={nodeY + layout.bodyY} width={inner} layout={layout} color={ink} />
          )}
          {view === 'list' && (
            <ListBody node={node} x={nodeX + pad} y={nodeY + layout.bodyY} width={inner} layout={layout} color={ink} editable={editable && !isDragging} graphId={graphId} />
          )}
        </>
      )}
    </g>
  );
}

export default memo(NodeView, (prev, next) => (
  prev.node === next.node &&
  prev.view === next.view &&
  prev.layout === next.layout &&
  prev.currentWidth === next.currentWidth &&
  prev.currentHeight === next.currentHeight &&
  prev.isSelected === next.isSelected &&
  prev.isDragging === next.isDragging &&
  prev.editable === next.editable &&
  prev.graphId === next.graphId &&
  prev.idPrefix === next.idPrefix
));
