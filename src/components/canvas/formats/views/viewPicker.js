/**
 * The view picker: a small grid of the ways a Thing can be shown. It opens
 * from the plus sign (to make a new Thing in a view) and from a node's pie
 * menu (to switch the view that node is in). Its state is a small store, so
 * the menus that open it call plain functions here; ViewPickerHost draws it.
 */
import { create } from 'zustand';
import useGraphStore from '../../../../store/graphStore.js';
import { isNodeView, PICKER_VIEWS } from './views.js';

export const useViewPickerStore = create(() => ({
  /**
   * null, or what the picker is open for:
   *  { mode: 'node', graphId, instanceId, at: { x, y } }: switch a node's view;
   *  { mode: 'new', at: { x, y }, onPick(view) }: the plus sign, making a Thing.
   * `at` is a point on screen.
   */
  request: null,
}));

export const openViewPicker = (request) => useViewPickerStore.setState({ request });
export const closeViewPicker = () => useViewPickerStore.setState({ request: null });

/** Show one placement of a Thing in a view ('thing' or null: its plain node). */
export function setNodeView(graphId, instanceId, view) {
  const store = useGraphStore.getState();
  const instance = store.graphs.get(graphId)?.instances?.get(instanceId);
  if (!instance) return false;
  const next = isNodeView(view) ? view : undefined;
  if (instance.view === next) return false;
  store.updateNodeInstance(graphId, instanceId, (inst) => {
    if (next) inst.view = next;
    else delete inst.view;
  }, { type: 'node_view', historyLabel: next ? `Shown as ${next}` : 'Shown as a Thing' });
  return true;
}

/** The view a placement is in now: 'thing' when none. */
export function currentViewOf(graphId, instanceId) {
  const inst = useGraphStore.getState().graphs.get(graphId)?.instances?.get(instanceId);
  return isNodeView(inst?.view) ? inst.view : 'thing';
}

/** The choices for what the picker is open for: an existing node can't become a formula. */
export function pickerChoices(request) {
  if (!request) return [];
  return request.mode === 'node' ? PICKER_VIEWS.filter((v) => v !== 'formula') : PICKER_VIEWS;
}

