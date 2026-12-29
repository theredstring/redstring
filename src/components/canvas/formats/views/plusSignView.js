/**
 * The plus sign and the view picker: what choosing a view there does. A view
 * of a Thing (Text, Image, List) is remembered on the plus sign (`view`) and
 * the plus sign asks for the Thing's name as a plain click would; once it
 * lands, its placement is shown in that view (plusSignMorph.js). Thing is the
 * plain click; Formula is New Formula.
 */
import useCanvasUIStore from '../../../../store/canvasUIStore.js';
import { isNodeView } from './views.js';

export function plusSignViewPick(view, { setPlusSign, newFormula }) {
  if (view === 'formula') {
    newFormula?.();
    return;
  }
  setPlusSign((ps) => {
    if (!ps || ps.mode !== 'appear') return ps;
    const next = { ...ps, prompting: true };
    if (isNodeView(view)) next.view = view;
    else delete next.view;
    return next;
  });
  useCanvasUIStore.getState().setNodeNamePrompt({ visible: true, name: '' });
}

/** The view a plus sign's Thing lands in, or null. */
export const plusSignViewOf = (plusSign) => (isNodeView(plusSign?.view) ? plusSign.view : null);
