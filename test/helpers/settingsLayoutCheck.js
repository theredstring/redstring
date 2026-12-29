/**
 * Everything wrong with a rendered Settings page's layout, as readable lines:
 * an empty list means it is sections of items and no item spaces or rules
 * itself. Shared by the Settings layout guard and any page tested on its own.
 */

const ITEM_CLASSES = ['settings-row', 'settings-slider-row', 'settings-note', 'settings-block', 'settings-group'];
const isItem = (el) => ITEM_CLASSES.some((c) => el.classList.contains(c));

/** Everything wrong with the rendered page, as readable lines. */
export const layoutProblems = (content) => {
  const problems = [];
  const page = content.querySelector('.settings-page');
  if (!page) return ['no .settings-page'];
  if (content.querySelector('hr')) problems.push('an <hr> on the page');

  for (const child of page.children) {
    // The one non-section child a page may have is a hidden input (Data's Import).
    if (child.tagName === 'INPUT' && child.style.display === 'none') continue;
    if (!child.classList.contains('settings-section')) problems.push(`page child is not a section: ${child.outerHTML.slice(0, 80)}`);
  }

  for (const body of page.querySelectorAll('.settings-section-body')) {
    for (const item of body.children) {
      if (!isItem(item)) problems.push(`section item is not a layout piece: ${item.outerHTML.slice(0, 80)}`);
    }
  }

  for (const item of page.querySelectorAll(ITEM_CLASSES.map((c) => `.${c}`).join(','))) {
    const { style } = item;
    for (const prop of ['margin', 'marginTop', 'marginBottom', 'padding', 'paddingTop', 'paddingBottom', 'border', 'borderTop', 'borderBottom']) {
      if (style[prop]) problems.push(`${item.className} sets its own ${prop}`);
    }
    // A row lives in a section's body, a group, or under another row.
    const home = item.parentElement;
    if (!home.classList.contains('settings-section-body')
      && !home.classList.contains('settings-group')
      && !home.classList.contains('settings-row-below')) {
      problems.push(`${item.className} sits outside a section: in ${home.className || home.tagName}`);
    }
  }
  return problems;
};
