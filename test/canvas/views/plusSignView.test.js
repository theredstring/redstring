import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../../src/utils.js', async (orig) => ({
  ...(await orig()),
  getNodeDimensions: (node) => (node?.view ? { currentWidth: 700, currentHeight: 300 } : { currentWidth: 120, currentHeight: 100 }),
}));
import useGraphStore from '../../../src/store/graphStore.js';
import useCanvasUIStore from '../../../src/store/canvasUIStore.js';
import { plusSignViewPick, plusSignViewOf } from '../../../src/components/canvas/formats/views/plusSignView.js';
import { finishPlusSignMorph } from '../../../src/components/canvas/actions/plusSignMorph.js';
import { cellUniverse } from './viewsTestWeb.js';

describe('the plus sign makes a Thing in a view', () => {
  beforeEach(() => {
    useGraphStore.setState(cellUniverse());
    useCanvasUIStore.getState().setNodeNamePrompt({ visible: false, name: '' });
  });

  it('choosing a view asks for the name, remembering the view', () => {
    let plusSign = { x: 0, y: 0, mode: 'appear', tempName: '' };
    const setPlusSign = (fn) => { plusSign = typeof fn === 'function' ? fn(plusSign) : fn; };
    plusSignViewPick('image', { setPlusSign, newFormula: vi.fn() });
    expect(plusSign).toMatchObject({ view: 'image', prompting: true });
    expect(useCanvasUIStore.getState().nodeNamePrompt.visible).toBe(true);
    expect(plusSignViewOf(plusSign)).toBe('image');
    plusSignViewPick('thing', { setPlusSign, newFormula: vi.fn() });
    expect(plusSign.view).toBeUndefined();
  });

  it('Formula is New Formula', () => {
    const newFormula = vi.fn();
    plusSignViewPick('formula', { setPlusSign: vi.fn(), newFormula });
    expect(newFormula).toHaveBeenCalled();
  });

  it('the Thing lands shown in that view, centred where the plus sign was', () => {
    let plusSign = { x: 500, y: 500, mode: 'morph', tempName: 'Mitochondrion', view: 'text' };
    const setPlusSign = (next) => { plusSign = next; };
    finishPlusSignMorph({
      plusSign,
      activeGraphId: 'main',
      getPlusSignMorphTarget: () => ({ dims: { currentWidth: 700, currentHeight: 300 }, center: { x: 500, y: 500 } }),
      storeActions: useGraphStore.getState(),
      setPlusSign,
    });
    const instances = [...useGraphStore.getState().graphs.get('main').instances.values()];
    const made = instances.find((i) => i.id === plusSign.landedInstanceId);
    expect(made).toMatchObject({ view: 'text', x: 150, y: 350 });
    expect(useGraphStore.getState().nodePrototypes.get(made.prototypeId).name).toBe('Mitochondrion');
  });
});
