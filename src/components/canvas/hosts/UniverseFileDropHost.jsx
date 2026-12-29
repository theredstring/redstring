import { useEffect } from 'react';
import useGraphStore from '../../../store/graphStore.js';
import useCanvasUIStore from '../../../store/canvasUIStore.js';
import { isUniverseFileDrag, readDroppedFiles, openDroppedFiles } from '../../../services/universeFileDrop.js';

// dragover keeps firing while a drag is over the window, even held still. When it
// stops, the drag is gone, whether or not the browser said so.
const DRAG_GONE_MS = 1000;

/**
 * A file dragged in from outside opens the Universes page in the left panel,
 * which shows where to let go (UniverseFileDropZone). A drop anywhere in the
 * window opens the file, as a double-click would. A drag that leaves puts the
 * panel back as it was. Renders nothing.
 */
export default function UniverseFileDropHost() {
  useEffect(() => {
    let before = null; // the panels as they were, while a drag is over the window
    let goneTimer = null;

    const begin = () => {
      if (before) return;
      const ui = useCanvasUIStore.getState();
      const graph = useGraphStore.getState();
      before = {
        left: graph.leftPanelExpanded,
        right: graph.rightPanelExpanded,
        view: ui.leftPanelActiveView,
      };
      graph.setLeftPanelExpanded(true);
      ui.openLeftPanelView('federation');
      ui.setUniverseFileDrag(true);
    };

    const end = ({ restore }) => {
      clearTimeout(goneTimer);
      if (!before) return;
      const ui = useCanvasUIStore.getState();
      const graph = useGraphStore.getState();
      ui.setUniverseFileDrag(false);
      if (restore) {
        if (before.view) ui.openLeftPanelView(before.view);
        graph.setLeftPanelExpanded(before.left);
        if (before.right) graph.setRightPanelExpanded(true);
      }
      before = null;
    };

    const onDragOver = (e) => {
      if (!isUniverseFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      begin();
      clearTimeout(goneTimer);
      goneTimer = setTimeout(() => end({ restore: true }), DRAG_GONE_MS);
    };

    const onDragLeave = (e) => {
      // Safari gives no relatedTarget even between elements, so go by the point too.
      const left = e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight;
      if (!e.relatedTarget && left) end({ restore: true });
    };

    const onDrop = (e) => {
      if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
      e.preventDefault();
      e.stopPropagation();
      const dropped = readDroppedFiles(e.dataTransfer);
      end({ restore: dropped.universes.length === 0 });
      if (dropped.universes.length === 0 && dropped.others === 0) return;
      import('../../../services/universeBackend.js')
        .then(({ default: universeBackend }) => openDroppedFiles(universeBackend, dropped))
        .catch((error) => console.warn('[UniverseFileDrop] Could not open the dropped file:', error?.message || error));
    };

    window.addEventListener('dragenter', onDragOver, true);
    window.addEventListener('dragover', onDragOver, true);
    window.addEventListener('dragleave', onDragLeave, true);
    window.addEventListener('drop', onDrop, true);
    return () => {
      end({ restore: false });
      window.removeEventListener('dragenter', onDragOver, true);
      window.removeEventListener('dragover', onDragOver, true);
      window.removeEventListener('dragleave', onDragLeave, true);
      window.removeEventListener('drop', onDrop, true);
    };
  }, []);

  return null;
}
