import { Upload } from 'lucide-react';
import useCanvasUIStore from '../../store/canvasUIStore.js';
import { useTheme } from '../../hooks/useTheme.js';

/** Where to let go of a file dragged in from outside (UniverseFileDropHost takes the drop). */
export default function UniverseFileDropZone() {
  const dragging = useCanvasUIStore((s) => s.universeFileDrag);
  const theme = useTheme();
  if (!dragging) return null;
  return (
    <div
      style={{
        position: 'absolute',
        inset: 8,
        zIndex: 10,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        borderRadius: 8,
        border: `2px dashed ${theme.canvas.brand}`,
        backgroundColor: theme.canvas.bg,
        color: theme.canvas.brandText,
        fontSize: '0.9rem',
        pointerEvents: 'none',
      }}
    >
      <Upload size={22} />
      Drop to Open
    </div>
  );
}
