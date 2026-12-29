import {
  NODE_WIDTH,
  NODE_HEIGHT,
  NODE_PADDING,
  EXPANDED_NODE_WIDTH,
  NODE_CORNER_RADIUS,
  NAME_AREA_FACTOR,
  IMAGE_MAX_ASPECT,
  IMAGE_MIN_ASPECT
} from './constants.js'; // Import necessary constants
import useGraphStore from './store/graphStore.js'; // Import store for textSettings
import { measureTextBlockHeight, measureTextWidth, buildNodeFontString, getTextMetricsVersion } from './services/textMeasurement.js';
import { nodeViewOf } from './components/canvas/formats/views/views.js';
import { viewDimensions } from './components/canvas/formats/views/viewGeometry.js';
import { listLineCount } from './components/canvas/formats/views/listRows.js';

// --- Define constants for preview dimensions ---
const PREVIEW_NODE_WIDTH = 720; // Wider for preview
const PREVIEW_NODE_MIN_HEIGHT = 720; // Making it a square
const PREVIEW_TEXT_AREA_HEIGHT = 100; // Fixed height for name in preview
const DESCRIPTION_LINE_HEIGHT = 33; // Height per line for description text — matches Node.jsx's rendered CSS line-height factor (33 * fontSize * lineSpacing * nodeScale)
const DESCRIPTION_MAX_LINES = 1; // Maximum lines to show (Node.jsx truncates to match)
const DESCRIPTION_PADDING = 8; // Padding around description text

// PERFORMANCE: Internal cache for dimension calculations
// This provides a second layer of caching beyond the caller's cache
const dimensionCache = new Map();
const MAX_CACHE_SIZE = 1000; // Prevent unbounded growth
let dimensionCacheMetricsVersion = 0;

// How far a text-only node may push past the max width to keep its name on one
// line. The cap exists so nodes don't sprawl; this is the graceful zone around it.
const TEXT_NODE_MAX_OVERSHOOT = 1.1;
// Horizontal cushion applied when a name is granted that overshoot. Without it the
// text box comes out the same width as the text to sub-pixel precision, and the
// browser's own rounding can re-wrap the very line this exists to keep together.
const OVERSHOOT_CUSHION = 1.01;

/**
 * Width of a text-only node in its unexpanded state.
 *
 * The 1.1x buffer keeps text off the padding edge — but `Math.min(..., sEW)` used
 * to annihilate it for any name landing near the cap. A name measuring 504.9px
 * against a 504px text box wrapped for want of 0.9px, and then got narrowed (see
 * the multi-line branch below) to a box slimmer than its own longest word. So a
 * name that overflows the cap by only a little is allowed to push past it, bounded
 * by TEXT_NODE_MAX_OVERSHOOT; genuinely long names still clamp and wrap.
 *
 * Both the unexpanded and previewing branches call this. They previously
 * open-coded two DIFFERENT buffers (`textWidth * 1.1` vs `textWidth + 20`) while
 * the preview one claimed to wrap "EXACTLY as it did in the unexpanded node" —
 * one function so that claim is true by construction.
 */
function unexpandedTextNodeWidth(textWidth, sW, sP, sEW, longestWord = 0) {
  const buffered = Math.max(sW, Math.min(textWidth * 1.1 + 2 * sP, sEW));
  if (buffered >= sEW) {
    const needed = textWidth * OVERSHOOT_CUSHION + 2 * sP;
    if (needed > sEW && needed <= sEW * TEXT_NODE_MAX_OVERSHOOT) return needed;
    // The name wraps anyway, but one of its words is just over the cap: the same
    // allowance keeps that word whole ("Telecommunication" was drawn
    // "Telecommunicatio / n"). Only words past the overshoot break mid-word.
    const wordNeeded = longestWord * OVERSHOOT_CUSHION + 2 * sP;
    if (wordNeeded > sEW && wordNeeded <= sEW * TEXT_NODE_MAX_OVERSHOOT) return wordNeeded;
  }
  return buffered;
}

/**
 * Width of the widest single word — the narrowest a text box can get before the
 * browser starts breaking mid-word (`overflow-wrap: break-word` in Node.jsx).
 */
function longestWordWidth(text, fontString) {
  let widest = 0;
  for (const word of String(text).split(/\s+/)) {
    if (!word) continue;
    const w = measureTextWidth(word, fontString);
    if (w > widest) widest = w;
  }
  return widest;
}

// --- getNodeDimensions Utility Function ---
export const getNodeDimensions = (node, isPreviewing = false, descriptionContent = null, lineHeightBase = 39, textSettingsOverride = null) => {
  // --- ADDED: Handle undefined nodes gracefully ---
  if (!node) {
    console.warn('[getNodeDimensions] Received undefined node, returning default dimensions');
    return {
      currentWidth: NODE_WIDTH,
      currentHeight: NODE_HEIGHT,
      textAreaHeight: NODE_HEIGHT,
      imageWidth: 0,
      calculatedImageHeight: 0,
      innerNetworkWidth: 0,
      innerNetworkHeight: 0,
      descriptionAreaHeight: 0
    };
  }

  // --- ADDED: Handle placeholder nodes from AbstractionCarousel ---
  if (node && (node.type === 'add_generic' || node.type === 'add_specific')) {
    const placeholderWidth = NODE_WIDTH * 1.2;
    return {
      currentWidth: placeholderWidth,
      currentHeight: NODE_HEIGHT,
      textAreaHeight: NODE_HEIGHT,
      imageWidth: 0,
      calculatedImageHeight: 0,
      innerNetworkWidth: 0,
      innerNetworkHeight: 0,
      descriptionAreaHeight: 0
    };
  }

  // A node drawn in a view (formats/views) has the view's box.
  const view = isPreviewing ? null : nodeViewOf(node);
  if (view) {
    const viewTextSettings = textSettingsOverride
      ? { ...useGraphStore.getState().textSettings, ...textSettingsOverride }
      : useGraphStore.getState().textSettings;
    const rowCount = view === 'list'
      ? (node.viewRowCount ?? listLineCount(useGraphStore.getState(), node.prototypeId))
      : 0;
    return viewDimensions(node, view, viewTextSettings || {}, { rowCount, neutral: !!textSettingsOverride });
  }

  // Use getters to access node properties
  const nodeName = node.getName ? node.getName() : (node.name || 'Unnamed Node'); // Handle potential plain objects gracefully for now?
  const thumbnailSrc = node.getThumbnailSrc ? node.getThumbnailSrc() : node.thumbnailSrc; // Use getter
  // Aspect ratio (height / width) of the image, driving how tall the node gets.
  // The plain-property fallback is load-bearing: nothing on the canvas is a `Node`
  // class instance any more (hydration spreads prototype + instance into a plain
  // object), so a getter-only read silently degraded to a hard-coded 1 and made
  // every image node square. Same shape as the two getters above it.
  const rawAspectRatio = node.getImageAspectRatio ? node.getImageAspectRatio() : node.imageAspectRatio;
  // A user upload being read/decoded reserves the image slot (square placeholder)
  // so the shimmer has somewhere to render before the real thumbnail exists.
  const imageLoading = node.imageLoading === true;
  // An image the graph says exists that we could not fetch. It reserves the slot
  // for the same reason the loading state does — collapsing the layout would
  // make an unreachable image indistinguishable from a node that never had one,
  // and would reflow the whole canvas the moment a connection drops.
  const imageMissing = node.imageMissing === true;
  // const imageSrc = node.getImageSrc ? node.getImageSrc() : node.imageSrc; // If needed for dimensions

  // PERFORMANCE: Check cache first
  // Create cache key based on all properties that affect dimensions
  // Include text settings to invalidate cache when text size changes
  // Callers (e.g. hover/control-panel previews) can pass a neutral override so their
  // node geometry stays "standard" regardless of the user's global text/node-size sliders.
  const baseTextSettings = useGraphStore.getState().textSettings;
  const textSettings = textSettingsOverride
    ? { ...baseTextSettings, ...textSettingsOverride }
    : baseTextSettings;
  const globalNodeScale = textSettings.nodeScale ?? 1.0;
  // Per-instance size (instance.sizeMul) layers ON TOP of the global node-size scope.
  // `nodeScale` below is the EFFECTIVE scale — geometry and text both derive from it,
  // so per-instance sizing scales the label along with the node automatically.
  // NOTE: this is sizeMul, NOT instance.scale — `scale` is the transient drag-lift
  // register (1 at rest, ~1.15 mid-grab) and must never drive layout, or nodes would
  // re-wrap their text on every grab. sizeMul is the persistent, saved size.
  // Neutral-preview callers pass textSettingsOverride to keep geometry canonical
  // regardless of the user's sliders — they likewise ignore per-instance size.
  const instanceSizeMul = textSettingsOverride ? 1.0 : (node.sizeMul ?? 1.0);
  const nodeScale = globalNodeScale * instanceSizeMul;
  // Effective nodeScale already encodes instanceScale, so it distinguishes two
  // instances of the same prototype at different sizes in the dimension cache.
  // rawAspectRatio is in the key because it can land AFTER the thumbnail does —
  // imageCache resolves its fetch asynchronously, and a file load re-queues from
  // semanticMetadata — so a key without it would serve stale square dims forever.
  const cacheKey = `${nodeName}-${thumbnailSrc || 'noimg'}-${rawAspectRatio ?? 'noar'}-${imageLoading ? 'loading' : 'idle'}-${imageMissing ? 'missing' : 'ok'}-${isPreviewing}-${descriptionContent || 'nodesc'}-${textSettings.fontSize}-${textSettings.lineSpacing}-${nodeScale}-${lineHeightBase}`;

  // A font arrived and the text measurements behind every cached entry are gone.
  const metricsVersion = getTextMetricsVersion();
  if (metricsVersion !== dimensionCacheMetricsVersion) {
    dimensionCache.clear();
    dimensionCacheMetricsVersion = metricsVersion;
  }

  const cached = dimensionCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const hasImage = Boolean(thumbnailSrc) || imageLoading || imageMissing; // thumbnail, a pending upload, or a reserved slot for one we couldn't fetch
  // We can't easily get naturalWidth/Height from a src string here.
  // We might need to pass pre-calculated image dimensions into the node data itself,
  // or adjust the logic to not rely on naturalWidth/Height if possible.
  // For now, let's assume hasValidImageDimensions might be simplified or handled differently.
  // const hasValidImageDimensions = hasImage && node.image.naturalWidth > 0; // This needs re-evaluation
  const hasValidImageDimensions = hasImage; // Simplification for now

  // Scaled geometry constants — all node geometry scales proportionally with nodeScale
  const sW   = NODE_WIDTH * 1.4 * nodeScale;
  const sH   = NODE_HEIGHT * 1.4 * nodeScale;
  const sP   = NODE_PADDING * 1.4 * nodeScale;
  const sEW  = EXPANDED_NODE_WIDTH * 1.4 * nodeScale;
  const sCR  = NODE_CORNER_RADIUS * 1.4 * nodeScale;
  const sPW  = PREVIEW_NODE_WIDTH * 1.4 * nodeScale;
  const sPMH = PREVIEW_NODE_MIN_HEIGHT * 1.4 * nodeScale;
  const sPTA = PREVIEW_TEXT_AREA_HEIGHT * 1.4 * nodeScale;
  const sICP = 24 * 1.4 * nodeScale; // INNER_CANVAS_PADDING

  // Augment textSettings so font measurement uses the proportionally scaled font size
  const augTs = { ...textSettings, fontSize: textSettings.fontSize * nodeScale };

  // --- Text Measurement (via Pretext — no DOM reflow) ---
  const fontString = buildNodeFontString(augTs);
  const textWidth = measureTextWidth(nodeName, fontString);

  // --- Determine base dimensions based on state ---
  let baseWidth, baseHeight, textWidthTarget;
  if (isPreviewing) {
    baseWidth = sPW;
    baseHeight = sPMH;
    // We want the text to wrap EXACTLY as it did in the unexpanded node — so this
    // uses the same helper that branch does, not a second hand-rolled buffer.
    const unexpandedWidth = unexpandedTextNodeWidth(textWidth, sW, sP, sEW, longestWordWidth(nodeName, fontString));
    textWidthTarget = unexpandedWidth - 2 * sP;
  } else if (hasImage) {
    baseWidth = sEW;
    baseHeight = sH; // Start with base, image adds later
    textWidthTarget = baseWidth - 2 * sP;
  } else {
    baseWidth = sW;
    baseHeight = sH;
    textWidthTarget = baseWidth - 2 * sP;
  }

  // --- Shared Constant ---
  const TEXT_V_PADDING_TOTAL = Math.round(79 * nodeScale); // Total vertical padding for preview mode

  // --- Calculate Dimensions Based on State ---
  let currentWidth, currentHeight, textAreaHeight, imageWidth, calculatedImageHeight, innerNetworkWidth, innerNetworkHeight, descriptionAreaHeight;
  // Where the box sits relative to the node's (x, y). Only the preview card moves:
  // it grows out of the node's middle, so it is centred on the node's resting box.
  let previewOffsetX = 0, previewOffsetY = 0;

  // Shared: compute scaled line height
  const scaledLineHeightShared = (lineHeightBase || 28) * nodeScale * augTs.lineSpacing;

  if (isPreviewing) {
    currentWidth = baseWidth;
    // Calculate textAreaHeight dynamically based on actual text wrapping with correct width
    // augTs.fontSize already folds in nodeScale, so this measures with a line height that
    // scales with font size (matches Node.jsx render: base * fontSize * lineSpacing * nodeScale).
    const textBlockHeight = measureTextBlockHeight(nodeName, textWidthTarget, augTs, lineHeightBase * augTs.fontSize);
    textAreaHeight = Math.max(sPTA, textBlockHeight + TEXT_V_PADDING_TOTAL);

    innerNetworkWidth = currentWidth - 2 * sP;

    // Calculate description area height dynamically based on actual content
    if (descriptionContent && descriptionContent.trim() && descriptionContent !== 'No description.') {
      // Measure actual text to determine how many lines we need. measureTextBlockHeight
      // multiplies the passed lineHeightBase by augTs.lineSpacing internally, so pass the
      // per-line px (pre-lineSpacing) here and apply the same multiply to maxAllowedHeight
      // below — both must use the exact per-line height Node.jsx's CSS actually renders
      // (33 * fontSize * lineSpacing * nodeScale), or the box comes out shorter than the
      // real lines of text and clips the last line (and any truncation ellipsis) off.
      const descriptionLineHeightPx = DESCRIPTION_LINE_HEIGHT * augTs.fontSize;
      const actualHeight = measureTextBlockHeight(descriptionContent, innerNetworkWidth, augTs, descriptionLineHeightPx);

      // Cap at DESCRIPTION_MAX_LINES but use actual height if smaller (fontSize-scaled to match render)
      const maxAllowedHeight = DESCRIPTION_MAX_LINES * descriptionLineHeightPx * augTs.lineSpacing;
      const contentHeight = Math.min(actualHeight, maxAllowedHeight);
      descriptionAreaHeight = contentHeight + 16 * nodeScale; // Padding (12px top + 4px bottom, matches Node.jsx)
    } else {
      // If no description, set height to 0
      descriptionAreaHeight = 0;
    }
    // Calculate network height based on dynamic textAreaHeight and description area, ensuring minimum height
    const availableHeightForNetwork = sPMH - textAreaHeight - descriptionAreaHeight;
    const minNetworkHeight = 300 * nodeScale;
    innerNetworkHeight = Math.max(minNetworkHeight, availableHeightForNetwork);

    // Final node height: text area + network + description spacing + description + inner canvas padding + border inset
    const DESCRIPTION_SPACING = descriptionAreaHeight > 0 ? 8 * nodeScale : 0;
    currentHeight = textAreaHeight + innerNetworkHeight + DESCRIPTION_SPACING + descriptionAreaHeight + sICP + 6;

    // Reset image dimensions
    imageWidth = 0;
    calculatedImageHeight = 0;

    const resting = getNodeDimensions(node, false, null, lineHeightBase, textSettingsOverride);
    previewOffsetX = (resting.currentWidth - currentWidth) / 2;
    previewOffsetY = (resting.currentHeight - currentHeight) / 2;
  } else if (hasImage) {
    currentWidth = baseWidth;
    // Calculate text block height based on expanded width
    // augTs.fontSize already folds in nodeScale, so this measures with a line height that
    // scales with font size (matches Node.jsx render: base * fontSize * lineSpacing * nodeScale).
    const textBlockHeight = measureTextBlockHeight(nodeName, textWidthTarget, augTs, lineHeightBase * augTs.fontSize);
    // Text area height is text height + vertical padding, with a minimum.
    textAreaHeight = Math.max(sH, textBlockHeight + TEXT_V_PADDING_TOTAL);

    // Calculate image dimensions
    imageWidth = currentWidth - 2 * sP;
    if (hasValidImageDimensions) {
      // Square is the fallback, not the rule: an upload still being decoded has no
      // ratio yet, so its reserved slot stays square and settles once the image lands.
      const aspectRatio = (typeof rawAspectRatio === 'number' && rawAspectRatio > 0)
        ? rawAspectRatio
        : 1;

      // Inside [IMAGE_MIN_ASPECT, IMAGE_MAX_ASPECT] the slot IS the image's shape, so
      // nothing is cropped. Past either bound the node stops growing/shrinking and the
      // image center-crops within the bound instead — free, because Node.jsx already
      // draws it with preserveAspectRatio="xMidYMid slice".
      const slotAspect = Math.min(Math.max(aspectRatio, IMAGE_MIN_ASPECT), IMAGE_MAX_ASPECT);
      calculatedImageHeight = imageWidth * slotAspect;

      // Adjust overall node height to accommodate image
      // Height = Text Area + Image Area + Bottom Padding
      currentHeight = textAreaHeight + calculatedImageHeight + sP;
    } else {
      calculatedImageHeight = 0; // Handle invalid image data
      currentHeight = textAreaHeight; // Just the text area height
    }
    // Reset network and description dimensions for non-preview modes
    innerNetworkWidth = 0;
    innerNetworkHeight = 0;
    descriptionAreaHeight = 0;
  } else {
    // --- Node WITHOUT Image ---
    const isSingleWord = !nodeName.includes(' ');

    // Determine width based on text length, clamped between sW and sEW
    currentWidth = unexpandedTextNodeWidth(textWidth, sW, sP, sEW, longestWordWidth(nodeName, fontString));

    // Line height scales with both font size and nodeScale (augTs.fontSize already includes nodeScale)
    const fontSizeScaledLineHeight = 45 * augTs.fontSize * augTs.lineSpacing;

    let textBlockHeight;
    // If it's a single word that actually fits the box, don't let it wrap. Tested
    // against the real text box rather than `currentWidth < sEW`, so a word granted
    // the overshoot above still takes this path instead of being measured as wrapped.
    if (isSingleWord && textWidth <= currentWidth - 2 * sP) {
      textBlockHeight = fontSizeScaledLineHeight;
    } else {
      const actualTextWidth = currentWidth - 2 * sP;
      textBlockHeight = measureTextBlockHeight(nodeName, actualTextWidth, augTs, 45 * augTs.fontSize);

      // For multi-line nodes at max width, try to find a narrower width that still
      // fits the same number of lines — avoids wide rectangular nodes with excess side space.
      if (currentWidth >= sEW) {
        const effectiveLineHeight = 45 * augTs.fontSize * augTs.lineSpacing;
        const numLines = Math.round(textBlockHeight / effectiveLineHeight);
        if (numLines > 1) {
          // Candidate: average line width * 1.3 buffer, floored at the widest word.
          //
          // The floor is load-bearing. Node.jsx renders the label with
          // `overflow-wrap: break-word`, so a box narrower than the longest word
          // doesn't reject the candidate — it breaks the word mid-glyph and still
          // comes out at the same line count, which is exactly what the
          // `candidateLines <= numLines` check below measures. "Bathymodiolin
          // Mussel" narrowed to a 329px text box while "Bathymodiolin" needs
          // 330.3px, and rendered as "Bathymodioli / n Mussel" in a node 175px
          // narrower than the cap. Never propose a width the words can't survive.
          //
          // The floor carries OVERSHOOT_CUSHION because Pretext under-measures
          // dash-joined words: "Hagen–Poiseuille" measures 394.87px but renders at
          // 395.61px, so a 395px box sent it to "Hagen– / Poiseuille / Equation".
          const candidateTextWidth = Math.ceil(
            Math.max((textWidth / numLines) * 1.3, longestWordWidth(nodeName, fontString) * OVERSHOOT_CUSHION)
          );
          const candidateWidth = Math.max(sW, Math.min(candidateTextWidth + 2 * sP, currentWidth));
          if (candidateWidth < currentWidth) {
            const candidateHeight = measureTextBlockHeight(nodeName, candidateTextWidth, augTs, 45 * augTs.fontSize);
            const candidateLines = Math.round(candidateHeight / effectiveLineHeight);
            if (candidateLines <= numLines) {
              currentWidth = candidateWidth;
              textBlockHeight = candidateHeight;
            }
          }
        }
      }
    }

    // Total height = text block + vertical padding, minimum sH.
    currentHeight = Math.max(sH, textBlockHeight + Math.round(67 * nodeScale));

    // The text area itself now effectively is the full height to allow vertical centering.
    textAreaHeight = currentHeight;

    // Reset image, network, and description dimensions for non-preview modes
    imageWidth = 0;
    calculatedImageHeight = 0;
    innerNetworkWidth = 0;
    innerNetworkHeight = 0;
    descriptionAreaHeight = 0;
  }

  // Ensure minimum height (redundant check, but safe)
  currentHeight = Math.max(currentHeight, sH);

  // Ensure all return values are numbers (prevent NaN)
  currentWidth = Number(currentWidth) || sW;
  currentHeight = Number(currentHeight) || sH;
  textAreaHeight = Number(textAreaHeight) || sH;
  imageWidth = Number(imageWidth) || 0;
  calculatedImageHeight = Number(calculatedImageHeight) || 0;
  innerNetworkWidth = Number(innerNetworkWidth) || 0;
  innerNetworkHeight = Number(innerNetworkHeight) || 0;
  descriptionAreaHeight = Number(descriptionAreaHeight) || 0;

  const result = {
    currentWidth,
    currentHeight,
    textAreaHeight,
    imageWidth,
    calculatedImageHeight,
    innerNetworkWidth,
    innerNetworkHeight,
    descriptionAreaHeight,
    scaledPadding: sP,
    scaledCornerRadius: sCR,
    previewOffsetX,
    previewOffsetY,
  };

  // PERFORMANCE: Store in cache with LRU eviction
  dimensionCache.set(cacheKey, result);

  // Implement simple LRU: if cache is too large, delete oldest entries
  if (dimensionCache.size > MAX_CACHE_SIZE) {
    const keysToDelete = [];
    let count = 0;
    const deleteCount = Math.floor(MAX_CACHE_SIZE * 0.2); // Delete oldest 20%

    for (const key of dimensionCache.keys()) {
      if (count++ < deleteCount) {
        keysToDelete.push(key);
      } else {
        break;
      }
    }

    keysToDelete.forEach(key => dimensionCache.delete(key));
  }

  return result;
};

// Add other utility functions here if needed

/**
 * Generates a thumbnail data URL from an image source.
 * @param {string | File} imageSource - The image source (data URL or File object).
 * @param {number} maxDimension - The maximum width or height for the thumbnail.
 * @returns {Promise<string>} A promise that resolves with the thumbnail data URL.
 */
export const generateThumbnail = (imageSource, maxDimension) => {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');

      let { width, height } = img;

      // Calculate new dimensions
      if (width > height) {
        if (width > maxDimension) {
          height = Math.round(height * (maxDimension / width));
          width = maxDimension;
        }
      } else {
        if (height > maxDimension) {
          width = Math.round(width * (maxDimension / height));
          height = maxDimension;
        }
      }

      canvas.width = width;
      canvas.height = height;

      // Draw the image onto the canvas
      ctx.drawImage(img, 0, 0, width, height);

      // Keep PNG for PNG sources (preserves transparency), JPEG for everything else
      const isPng = typeof imageSource === 'string' &&
        (imageSource.startsWith('data:image/png') || imageSource.toLowerCase().endsWith('.png'));
      const thumbnailDataUrl = isPng
        ? canvas.toDataURL('image/png')
        : canvas.toDataURL('image/jpeg', 0.8);
      resolve(thumbnailDataUrl);
    };
    img.onerror = (error) => {
      console.error("Error loading image for thumbnail generation:", error);
      reject(new Error("Could not load image"));
    };

    // Set the image source
    if (imageSource instanceof File) {
      const reader = new FileReader();
      reader.onload = (e) => {
        img.src = e.target.result;
      };
      reader.onerror = (error) => {
        console.error("Error reading file for thumbnail generation:", error);
        reject(new Error("Could not read file"));
      };
      reader.readAsDataURL(imageSource);
    } else if (typeof imageSource === 'string') {
      img.src = imageSource;
    } else {
      reject(new Error("Invalid image source type"));
    }
  });
};

// Decode a data URL into an HTMLImageElement (resolves with the loaded <img>).
const decodeDataUrl = (dataUrl) => new Promise((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => reject(new Error('decode-failed'));
  img.src = dataUrl;
});

const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error || new Error('read-failed'));
  reader.readAsDataURL(blob);
});

/**
 * Reads a user-selected image File into a browser-decodable data URL.
 *
 * Handles HEIC/HEIF (the default format for iPhone and many Android tablet
 * cameras), which browsers cannot decode natively via <img> — attempting to
 * do so fails silently and no image ever appears. We first try a native decode
 * (fast path for JPEG/PNG/WebP/GIF), and only if that fails do we lazy-load
 * heic-to to transcode to JPEG. The lazy import keeps the decoder (a libheif
 * wasm build) out of the main bundle until a HEIC/HEIF is actually chosen.
 *
 * @param {File} file - The image file from a file input.
 * @returns {Promise<{ dataUrl: string, width: number, height: number }>}
 * @throws {Error} with a user-presentable .message if the image can't be read/decoded.
 */
export const loadImageFileAsDataUrl = async (file) => {
  if (!file) throw new Error('No file provided');

  // Fast path: read + native decode. Works for JPEG/PNG/WebP/GIF.
  const rawDataUrl = await blobToDataUrl(file);
  try {
    const img = await decodeDataUrl(rawDataUrl);
    return { dataUrl: rawDataUrl, width: img.naturalWidth, height: img.naturalHeight };
  } catch {
    // Native decode failed — most commonly HEIC/HEIF. Try transcoding to JPEG.
  }

  let jpegBlob;
  try {
    // The /csp build: the default build compiles code with `new Function`
    // inside its worker, which the app's Content-Security-Policy (no
    // 'unsafe-eval', index.html) refuses.
    const { heicTo } = await import('heic-to/csp');
    jpegBlob = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.9 });
  } catch (err) {
    // Surface the real decoder error so genuinely-unsupported files are
    // distinguishable from library/transcode failures.
    const reason = err?.message || err?.name || String(err);
    throw new Error(`Couldn't read this image (${file.type || 'unknown type'}): ${reason}. Try a JPEG or PNG.`);
  }

  const convertedUrl = await blobToDataUrl(jpegBlob);
  const img = await decodeDataUrl(convertedUrl);
  return { dataUrl: convertedUrl, width: img.naturalWidth, height: img.naturalHeight };
};

/**
 * One definition, one description. A Thing's first definition is described by
 * the Thing's own description — the text Wikipedia, the Wizard and the Bio have
 * always written — and each later definition by its own Web's description, so a
 * Thing that means two things can say two things.
 *
 * @param {{description?: string, definitionGraphIds?: string[]}} thing - The prototype (or a hydrated node).
 * @param {string} graphId - One of its definition graphs.
 * @param {string} [webDescription] - That graph's `description`.
 * @returns {string}
 */
export const getDefinitionDescription = (thing, graphId, webDescription) => {
  const own = typeof webDescription === 'string' ? webDescription : '';
  if (graphId && thing?.definitionGraphIds?.[0] === graphId) return thing?.description || own;
  return own;
};
