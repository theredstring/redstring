/**
 * The screen that holds the canvas while a universe is still arriving.
 *
 * What it replaces: a five-second timer that ended the wait on the user's
 * behalf and marked the UI loaded while the read was still running. That put
 * an empty canvas and a "create something" button in front of a universe that
 * was seconds away — and if the user accepted the invitation, the arriving
 * universe was discarded to protect their edits.
 *
 * So the things worth pinning are that the screen never ends the wait itself
 * or offers to (Start Without It opened an empty canvas and was removed), and
 * that a fast load is not cluttered by the apparatus built for a slow one.
 */
import React from 'react';
import { render, screen, cleanup, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import UniverseLoadingScreen from '../../src/components/UniverseLoadingScreen.jsx';

const advance = async (ms) => {
  await act(async () => { vi.advanceTimersByTime(ms); });
};

describe('UniverseLoadingScreen', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('names the universe it is waiting on', () => {
    render(<UniverseLoadingScreen universeName="Claude's Chambers" />);
    expect(screen.getByText("Loading Claude's Chambers")).toBeTruthy();
  });

  it('falls back to generic wording when the name is not known yet', () => {
    render(<UniverseLoadingScreen />);
    expect(screen.getByText('Preparing your universe…')).toBeTruthy();
  });

  it('has no button to stop waiting, however long it runs', async () => {
    render(<UniverseLoadingScreen universeName="Chloroplast" />);
    await advance(60000);
    expect(screen.queryByText('Start Without It')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Loading Chloroplast')).toBeTruthy();
  });

  it('counts the seconds once waiting is worth remarking on', async () => {
    render(<UniverseLoadingScreen universeName="Chloroplast" />);
    await advance(3000);
    expect(screen.getByText('3s')).toBeTruthy();
  });
});
