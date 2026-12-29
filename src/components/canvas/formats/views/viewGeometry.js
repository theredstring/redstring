/**
 * How big a node drawn in a view is, and where its parts sit. getNodeDimensions
 * hands a node in a view to `viewDimensions`, so every place that sizes a node
 * (connections, hit tests, culling, groups, the plus sign's morph) agrees with
 * what NodeView draws. The box scales with the global node size and the
 * instance's own size (sizeMul), like a plain node's.
 */
import {
  EXPANDED_NODE_WIDTH, NODE_PADDING, NODE_CORNER_RADIUS, IMAGE_MIN_ASPECT, IMAGE_MAX_ASPECT,
} from '../../../../constants.js';
import { measureTextBlockHeight, getTextMetricsVersion } from '../../../../services/textMeasurement.js';

// Shares of the node label's 45px font.
const TITLE_SHARE = 0.62;
const BODY_SHARE = 0.5;
export const TEXT_MAX_BIO_LINES = 14;
const TITLE_MAX_LINES = 2;

// Widths, as shares of a plain image node's.
const WIDTH_SHARE = { text: 1.25, image: 1.5, list: 1.15 };

const cache = new Map();
const MAX_CACHE = 500;

/** Lines of `text` at `px` in `width`, measured like a node's label. */
function linesOf(text, width, px, lineSpacing) {
  if (!text) return 1;
  const h = measureTextBlockHeight(text, Math.max(1, width), { fontSize: px / 45, lineSpacing }, px);
  return Math.max(1, Math.round(h / (px * lineSpacing)));
}

/**
 * The box of a node drawn in `view`. `rowCount` is the List view's number of
 * lines (listLineCount). The result has getNodeDimensions' fields, and
 * `viewLayout` with what NodeView needs to draw it.
 */
export function viewDimensions(node, view, textSettings = {}, { rowCount = 0, neutral = false } = {}) {
  const fontSize = textSettings.fontSize ?? 1;
  const lineSpacing = textSettings.lineSpacing ?? 1;
  const nodeScale = (textSettings.nodeScale ?? 1) * (neutral ? 1 : (node.sizeMul ?? 1));
  const name = node.name || 'Untitled';
  const bio = view === 'text' ? String(node.description || '').trim() : '';
  const aspect = view === 'image' ? (node.imageAspectRatio ?? null) : null;
  const hasImage = view === 'image' && !!node.thumbnailSrc;
  const key = `${getTextMetricsVersion()}|${view}|${name}|${bio}|${aspect}|${hasImage}|${rowCount}|${fontSize}|${lineSpacing}|${nodeScale}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const pad = NODE_PADDING * 1.4 * nodeScale;
  const cornerRadius = NODE_CORNER_RADIUS * 1.4 * nodeScale;
  const width = EXPANDED_NODE_WIDTH * 1.4 * nodeScale * (WIDTH_SHARE[view] || 1);
  const inner = width - 2 * pad;
  const titlePx = 45 * TITLE_SHARE * fontSize * nodeScale;
  const titleLH = titlePx * 1.2 * lineSpacing;
  const bodyPx = 45 * BODY_SHARE * fontSize * nodeScale;
  const bodyLH = bodyPx * 1.45 * lineSpacing;
  const rowLH = bodyPx * 1.7 * lineSpacing;
  const gap = pad * 0.45;

  const layout = { view, pad, gap, titlePx, titleLH, bodyPx, bodyLH, rowLH, cornerRadius };
  let height;
  if (view === 'image') {
    const frame = pad * 0.5;
    const ratio = Math.min(Math.max(typeof aspect === 'number' && aspect > 0 ? aspect : 0.75, IMAGE_MIN_ASPECT), IMAGE_MAX_ASPECT);
    const imageW = width - 2 * frame;
    const imageH = imageW * ratio;
    Object.assign(layout, { frame, imageX: frame, imageY: frame, imageW, imageH, titleLines: 1, titleY: frame + imageH + gap * 0.8 });
    height = frame + imageH + gap * 0.8 + titleLH + pad * 0.7;
  } else {
    const titleLines = Math.min(TITLE_MAX_LINES, linesOf(name, inner, titlePx, lineSpacing));
    const titleH = titleLines * titleLH;
    const top = pad * 0.8;
    Object.assign(layout, { titleLines, titleY: top, titleH, bodyY: top + titleH + gap });
    if (view === 'text') {
      const bodyLines = Math.min(TEXT_MAX_BIO_LINES, linesOf(bio, inner, bodyPx, lineSpacing));
      layout.bodyLines = bodyLines;
      height = top + titleH + gap + bodyLines * bodyLH + pad * 0.8;
    } else {
      // The list's rows and its "add a line" row.
      const lines = Math.max(0, rowCount) + 1;
      layout.lines = lines;
      height = top + titleH + gap + lines * rowLH + pad * 0.6;
    }
  }

  const result = {
    currentWidth: width,
    currentHeight: height,
    textAreaHeight: layout.titleH ?? layout.titleLH,
    imageWidth: 0,
    calculatedImageHeight: 0,
    innerNetworkWidth: 0,
    innerNetworkHeight: 0,
    descriptionAreaHeight: 0,
    scaledPadding: pad,
    scaledCornerRadius: cornerRadius,
    previewOffsetX: 0,
    previewOffsetY: 0,
    viewLayout: layout,
  };
  cache.set(key, result);
  if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  return result;
}

export const clearViewDimensionCache = () => cache.clear();
