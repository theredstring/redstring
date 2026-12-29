import React from 'react';
import MaroonSlider from '../MaroonSlider.jsx';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import './SettingsLayout.css';

/**
 * The layout pieces every Settings page is built from.
 *
 * Spacing and lines used to be decided row by row: a row drew a hairline under
 * itself, a slider drew none, a divider was an <hr> placed by hand, and every
 * seam where those disagreed got its own fix (an `--attached` row, a `--ruled`
 * row, a 22px pad for an unlabeled slider, a `-8px` margin on a note). Each new
 * row could land in a seam nobody had patched yet.
 *
 * Now the structure decides, in one place (SettingsLayout.css):
 *
 *   <SettingsPage>                 a page: tokens live here
 *     <SettingsSection title>      a rule between sections, never by hand
 *       <SettingsRow />            an item: a hairline BETWEEN items, never
 *       <SettingsSlider />           after one, whatever kind each item is
 *       <SettingsGroup>            items that belong together: no line inside,
 *         <SettingsRow />            one fixed gap between them
 *       </SettingsGroup>
 *       <SettingsNote />           a line of text as an item of its own
 *     </SettingsSection>
 *   </SettingsPage>
 *
 * Anything that belongs to a row (the slider a toggle governs, the result of a
 * Test button, a list it opens) goes INSIDE that row, as `slider` or children,
 * and sits a fixed small gap under it.
 *
 * A guard test (test/components/settingsLayoutGuard.test.jsx) fails if a page
 * goes back to drawing its own rows, dividers or margins.
 */

/**
 * MODULE scope, every piece in this file, and it is not a style preference.
 *
 * Toggle and OptionGroup were once declared inside SettingsModal, where they
 * were a NEW component type on every render, so React could not match them
 * against the previous tree and unmounted and
 * remounted the whole subtree each time — new DOM nodes, fresh state, on every
 * keystroke and every store update the modal listens to.
 *
 * That broke the pills for a mouse while leaving them working under a finger,
 * which is a strange enough symptom to be worth writing down. A `click` is
 * synthesised only when mousedown and mouseup land on the SAME element; swap
 * the node between them and no click is ever produced. Touch never depended on
 * that pairing — PanelIconButton acts on `touchend` directly — so a finger
 * selected fine while a cursor did nothing. The remount also reset each
 * button's own hover state, which is the flicker that went with it.
 */

const cx = (...names) => names.filter(Boolean).join(' ');

/** A whole page. The spacing tokens are set on it. */
export const SettingsPage = ({ children, className }) => (
  <div className={cx('settings-page', className)}>{children}</div>
);

/**
 * A titled run of items. Two sections in a row get one rule between them, with
 * the same space on both sides of it. A section with no title still gets the
 * rule, so a page can split without naming the split.
 */
export const SettingsSection = ({ title, description, children, className, ...rest }) => (
  <section className={cx('settings-section', className)} {...rest}>
    {title && <h3 className="settings-section-subtitle">{title}</h3>}
    {description && <div className="settings-section-intro">{description}</div>}
    <div className="settings-section-body">{children}</div>
  </section>
);

/**
 * A label (and its description) opposite a control.
 *
 * `control` sits on the right and may be a fragment of several. `slider` is a
 * MaroonSlider's props for a bar the row governs, drawn under it with no line
 * between; it takes the row's title as its accessible name. `children` go
 * under the row the same way: a test result, an expanded list, a hint.
 */
export const SettingsRow = ({ title, description, control, slider, children, className, ...rest }) => {
  const sliderProps = slider
    ? { ariaLabel: typeof title === 'string' ? title : undefined, ...slider }
    : null;
  return (
    <div className={cx('settings-row', className)} {...rest}>
      <div className="settings-row-main">
        <div className="settings-row-label">
          {title}
          {description && <div className="settings-row-description">{description}</div>}
        </div>
        {control}
      </div>
      {sliderProps && (
        <div className="settings-row-below">
          <MaroonSlider {...sliderProps} />
        </div>
      )}
      {children != null && children !== false && <div className="settings-row-below">{children}</div>}
    </div>
  );
};

/** A slider that names itself, as an item of its own. `description` sits under the bar. */
export const SettingsSlider = ({ description, className, ...slider }) => (
  <div className={cx('settings-slider-row', className)}>
    <MaroonSlider {...slider} />
    {description && <div className="settings-row-description">{description}</div>}
  </div>
);

/**
 * Items that read as one: a switch and the settings it unlocks. No line
 * between them, one fixed gap, and a line around the group as a whole.
 */
export const SettingsGroup = ({ children, className }) => (
  <div className={cx('settings-group', className)}>{children}</div>
);

/**
 * A line of text as an item: an empty state, a status, a warning. `tone`
 * "error" colours it as one and announces it.
 */
export const SettingsNote = ({ tone, children, className, ...rest }) => (
  <div
    className={cx('settings-note', tone && `settings-note--${tone}`, className)}
    role={tone === 'error' ? 'alert' : undefined}
    {...rest}
  >
    {children}
  </div>
);

/** Free content as an item: it gets the item's padding and lines and nothing else. */
export const SettingsBlock = ({ children, className, ...rest }) => (
  <div className={cx('settings-block', className)} {...rest}>{children}</div>
);

/**
 * The pill every Settings button is. One place for the size, so a row's button
 * can't come out a pixel taller than its neighbour's.
 */
export const SettingsButton = ({ label, style, ...rest }) => (
  <PanelIconButton
    label={label}
    labelFontSize={11}
    variant="outline"
    style={{ padding: '5px 12px', flexShrink: 0, ...style }}
    {...rest}
  />
);

/** Several buttons side by side. `align` "start" for a group that isn't opposite a label. */
export const SettingsButtons = ({ children, align, stacked = false }) => (
  <div className={cx(
    'settings-option-group',
    stacked && 'settings-option-group--stacked',
    align === 'start' && 'settings-option-group--start'
  )}
  >
    {children}
  </div>
);

/** Checkbox styled as a track-and-thumb switch. */
export const Toggle = ({ checked, onChange, disabled = false }) => (
  <label className="settings-toggle" style={disabled ? { opacity: 0.4, pointerEvents: 'none' } : undefined}>
    <input type="checkbox" checked={!!checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    <span className="settings-toggle-track" />
    <span className="settings-toggle-thumb" />
  </label>
);

/**
 * A radio group built out of the panel's pill button, `active` marking the
 * chosen one. This is the same construction as the Concepts/Related switch in
 * the Semantic Web Search view: the selected pill wears the pie menu's lit
 * state, so "selected" and "hovered" are one visual idea rather than two.
 */
export const OptionGroup = ({ options, value, onChange, stacked = false, disabled = false }) => (
  <SettingsButtons stacked={stacked}>
    {options.map(opt => (
      <SettingsButton
        key={opt.value}
        label={opt.label}
        active={value === opt.value}
        disabled={disabled}
        onClick={() => onChange(opt.value)}
        style={{ flexShrink: undefined }}
      />
    ))}
  </SettingsButtons>
);
