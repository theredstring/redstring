import React, { useEffect, useRef, useState } from 'react';
import { SettingsRow, SettingsButton } from './SettingsLayout.jsx';

/** How long a button asking "Sure?" waits for the second press. */
const CONFIRM_WINDOW_MS = 4000;

/**
 * A Settings row whose control is a single button: label and reason on the
 * left. A SettingsRow like any other, so it spaces and rules the same way;
 * `children` go under it, as they do under any row.
 *
 * With `confirmLabel`, the first press only arms it: the button reads
 * `confirmLabel` for a few seconds and a second press acts. For the rows that
 * throw something away. `busy` swaps the label while the action runs.
 */
const ActionRow = ({ title, description, actionLabel, confirmLabel = null, busy = false, busyLabel = null, disabled = false, onClick, children }) => {
  const [armed, setArmed] = useState(false);
  const timer = useRef(null);

  useEffect(() => () => clearTimeout(timer.current), []);

  const press = () => {
    if (!confirmLabel || armed) {
      clearTimeout(timer.current);
      setArmed(false);
      onClick?.();
      return;
    }
    setArmed(true);
    timer.current = setTimeout(() => setArmed(false), CONFIRM_WINDOW_MS);
  };

  const label = busy ? (busyLabel || actionLabel) : armed ? confirmLabel : actionLabel;

  return (
    <SettingsRow
      title={title}
      description={description}
      control={(
        <SettingsButton
          label={label}
          active={armed}
          disabled={disabled || busy}
          onClick={press}
        />
      )}
    >
      {children}
    </SettingsRow>
  );
};

export default ActionRow;
