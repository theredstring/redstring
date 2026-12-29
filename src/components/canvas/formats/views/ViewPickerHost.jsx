/**
 * Draws the view picker (viewPicker.js): a grid of the ways a Thing can be
 * shown, each a tile with its mark and name, the one in use marked. Choosing
 * one switches the node's view, or tells the plus sign what to make.
 */
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AlignLeft, Image as ImageIcon, ListTree, Sigma, RectangleHorizontal } from 'lucide-react';
import { useViewPickerStore, closeViewPicker, setNodeView, currentViewOf, pickerChoices } from './viewPicker.js';
import { VIEW_LABELS, VIEW_HINTS } from './views.js';
import './views.css';

const ICONS = { thing: RectangleHorizontal, text: AlignLeft, image: ImageIcon, list: ListTree, formula: Sigma };
const PANEL_W = 268;

export default function ViewPickerHost() {
  const request = useViewPickerStore((s) => s.request);
  const panelRef = useRef(null);

  useEffect(() => {
    if (!request) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeViewPicker(); } };
    const onDown = (e) => { if (panelRef.current && !panelRef.current.contains(e.target)) closeViewPicker(); };
    window.addEventListener('keydown', onKey, true);
    // After the press that opened it has finished.
    const t = setTimeout(() => window.addEventListener('pointerdown', onDown, true), 0);
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [request]);

  if (!request || typeof document === 'undefined') return null;
  const choices = pickerChoices(request);
  const current = request.mode === 'node' ? currentViewOf(request.graphId, request.instanceId) : null;

  const choose = (view) => {
    closeViewPicker();
    if (request.mode === 'node') setNodeView(request.graphId, request.instanceId, view);
    else request.onPick?.(view);
  };

  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const left = Math.max(8, Math.min((request.at?.x ?? vw / 2) - PANEL_W / 2, vw - PANEL_W - 8));
  const top = Math.max(8, Math.min((request.at?.y ?? vh / 2) + 16, vh - 260));

  return createPortal(
    <div
      ref={panelRef}
      className="view-picker"
      role="dialog"
      aria-label={request.mode === 'node' ? 'Show this Thing as' : 'Make a Thing shown as'}
      style={{ left, top, width: PANEL_W }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
    >
      <div className="view-picker-title">{request.mode === 'node' ? 'Show as' : 'New, shown as'}</div>
      <div className="view-picker-grid">
        {choices.map((view) => {
          const Icon = ICONS[view];
          const active = view === current;
          return (
            <button
              key={view}
              type="button"
              className={`view-picker-tile${active ? ' active' : ''}`}
              aria-pressed={active}
              title={VIEW_HINTS[view]}
              onClick={() => choose(view)}
            >
              <Icon size={26} strokeWidth={2.25} />
              <span>{VIEW_LABELS[view]}</span>
            </button>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
