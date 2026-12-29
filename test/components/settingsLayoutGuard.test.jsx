import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import SettingsModal from '../../src/components/SettingsModal.jsx';

/**
 * Settings spacing and lines come from structure (settings/SettingsLayout.jsx
 * and .css), never from a page. This holds that line two ways:
 *
 *  - in the source: no Settings page may draw its own row, divider, section
 *    title, slider row or switch, or restate the pieces it should import;
 *  - in the DOM: every page, rendered, is sections of items and nothing else,
 *    and no item carries its own margin, padding or border.
 *
 * A page that needs a layout this can't express needs a new piece in
 * SettingsLayout.jsx, where every page gets it, rather than an exception here.
 */

const ROOT = path.resolve(__dirname, '../..');
const SETTINGS_DIR = path.join(ROOT, 'src/components/settings');

const pageSources = () => [
  path.join(ROOT, 'src/components/SettingsModal.jsx'),
  ...fs.readdirSync(SETTINGS_DIR)
    .filter((f) => /\.jsx$/.test(f) && !/\.test\.jsx$/.test(f) && f !== 'SettingsLayout.jsx')
    .map((f) => path.join(SETTINGS_DIR, f))
];

// What a page used to write by hand, and SettingsLayout.jsx now writes for it.
const FORBIDDEN = [
  [/className=["'`][^"'`]*\bsettings-row\b(?!-)/, 'a hand-built .settings-row (use SettingsRow)'],
  [/\bsettings-row--/, 'a row variant (--attached / --ruled): put the slider in the row, or use SettingsGroup'],
  [/\bsettings-slider-row\b/, 'a hand-built slider row (use SettingsSlider, or a row\'s `slider`)'],
  [/\bsettings-section-divider\b|<hr\b/, 'a hand-placed divider (sections draw their own rule)'],
  [/className=["'`][^"'`]*\bsettings-section-subtitle\b/, 'a hand-placed section title (use SettingsSection title)'],
  [/className=["'`]settings-toggle["'`]/, 'a restated switch (import Toggle)'],
  [/const (Toggle|OptionGroup) = /, 'a restated Toggle / OptionGroup (import it)'],
  [/margin(Top|Bottom)?:\s*['"]?-\d/, 'a negative margin pulling a line into place']
];

describe('Settings layout guard: source', () => {
  for (const file of pageSources()) {
    it(`${path.relative(ROOT, file)} draws no layout of its own`, () => {
      const src = fs.readFileSync(file, 'utf8');
      const problems = [];
      src.split('\n').forEach((line, i) => {
        for (const [pattern, why] of FORBIDDEN) {
          if (pattern.test(line)) problems.push(`line ${i + 1}: ${why}\n    ${line.trim()}`);
        }
      });
      expect(problems, problems.join('\n')).toEqual([]);
    });
  }
});

const ITEM_CLASSES = ['settings-row', 'settings-slider-row', 'settings-note', 'settings-block', 'settings-group'];
const isItem = (el) => ITEM_CLASSES.some((c) => el.classList.contains(c));

/** Everything wrong with the rendered page, as readable lines. */
const layoutProblems = (content) => {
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

const nav = (name) => screen.getAllByRole('button').find((b) => b.textContent.trim() === name);

beforeEach(() => {
  localStorage.clear();
  // Debug is a page too, and the one with the most hand-made parts in it.
  localStorage.setItem('redstring_debug_settings_unlocked', 'true');
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe('Settings layout guard: every page', () => {
  it('is sections of items, and no item spaces or rules itself', () => {
    render(<SettingsModal isVisible onClose={() => {}} />);
    const titles = [...document.querySelectorAll('.modal-nav-item')].map((b) => b.textContent.trim());
    expect(titles.length).toBeGreaterThan(8);

    const report = {};
    for (const title of titles) {
      fireEvent.click(nav(title));
      const content = document.querySelector('.settings-modal-content');
      const problems = layoutProblems(content);
      if (problems.length) report[title] = problems;
    }
    expect(report).toEqual({});
  });
});
