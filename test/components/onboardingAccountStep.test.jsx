import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import AccountStep from '../../src/components/onboarding/AccountStep.jsx';
import useAccountStore from '../../src/services/accounts/accountStore.js';
import { __setAccountsUrlForTests } from '../../src/services/accounts/accountsConfig.js';
import { __resetAccountsForTests } from '../../src/services/accounts/accountsClient.js';

const theme = { canvas: { brandText: '#800', textPrimary: '#000', textSecondary: '#333', border: '#999' }, darkMode: false };
const hubCard = ({ title, description, children }) => (<div><h3>{title}</h3>{description && <p>{description}</p>}{children}</div>);
const hubActions = (children) => <div>{children}</div>;
const primaryCta = ({ label, onClick }) => <button onClick={onClick}>{label}</button>;

const renderStep = (props = {}) => render(
  <AccountStep theme={theme} isCompactLayout={false} hubCard={hubCard} hubActions={hubActions} primaryCta={primaryCta} hubButtonStyle={{}} backButton={null} showWelcome {...props} />
);

beforeEach(() => {
  cleanup();
  __setAccountsUrlForTests('https://accounts.example.test');
  __resetAccountsForTests({ open: () => {} });
  useAccountStore.setState({ status: 'signed-out', me: null, config: { providers: ['google', 'github'], billing: true, plans: [
    { id: 'free', name: 'Free', max_universes: 1, max_bytes: 150 * 1024 * 1024, price_label: 'Free' },
    { id: 'cloud', name: 'Cloud', max_universes: null, max_bytes: 5 * 1024 ** 3, price_label: '$5 a month' },
    { id: 'pro', name: 'Pro', max_universes: null, max_bytes: 10 * 1024 ** 3, price_label: null },
  ] }, notice: null, busy: null });
});

describe('onboarding account step', () => {
  it('offers Google, GitHub and the plans, and skipping goes straight on', () => {
    const onContinue = vi.fn();
    renderStep({ onContinue });
    expect(screen.getByText('Create an account?')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeTruthy();
    expect(screen.getByText('Cloud · $5 a month')).toBeTruthy();
    expect(screen.getByText('Pro · Price coming soon')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue without an account' }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('remembers to come back here before leaving for sign-in', () => {
    const onBeforeSignIn = vi.fn();
    renderStep({ onContinue: () => {}, onBeforeSignIn });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with GitHub' }));
    expect(onBeforeSignIn).toHaveBeenCalledTimes(1);
  });

  it('once signed in, shows who and continues', () => {
    useAccountStore.setState({ status: 'signed-in', me: { user: { name: 'Ada Test' }, plan: { name: 'Free' } } });
    renderStep({ onContinue: () => {} });
    expect(screen.getByText("You're signed in")).toBeTruthy();
    expect(screen.getByText('Ada Test')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy();
  });
});
