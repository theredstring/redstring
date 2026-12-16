import React, { useEffect, useState } from 'react';
import { CheckCircle, AlertCircle } from 'lucide-react';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import useAccountStore from '../../services/accounts/accountStore.js';
import { startSignIn, loadConfig } from '../../services/accounts/accountsClient.js';
import { PROVIDER_NAMES, FALLBACK_PLANS, planSummary, planExtra, priceLabel } from '../accounts/accountText.js';

/**
 * Onboarding: the optional account page, after Get the App.
 *
 * "Continue without an account" goes on to the hub exactly as before, and
 * nothing about an account is asked again during setup. Signing in leaves
 * this page (the web redirects to Google or GitHub; the apps open the system
 * browser) and comes back here, now signed in, with Continue to the hub.
 * Plans are shown, not sold: upgrading lives in Settings → Account.
 *
 * Rendered inside StorageSetupModal, which passes its own card and button
 * helpers so the page matches the others.
 */
const AccountStep = ({ theme, isCompactLayout, hubCard, hubActions, primaryCta, backButton, showWelcome, onContinue, onBeforeSignIn, hubButtonStyle }) => {
  const status = useAccountStore((s) => s.status);
  const me = useAccountStore((s) => s.me);
  const config = useAccountStore((s) => s.config);
  const notice = useAccountStore((s) => s.notice);
  const busy = useAccountStore((s) => s.busy);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!config) loadConfig().catch(() => {});
  }, [config]);

  const providers = config?.providers || ['google', 'github'];
  const plans = config?.plans || FALLBACK_PLANS;
  const signedIn = status === 'signed-in' && me;

  const signIn = (provider) => {
    setError(null);
    onBeforeSignIn?.();
    startSignIn(provider, { from: 'onboarding' }).catch(() => setError("Couldn't start sign-in. Try again."));
  };

  const heading = (
    <div style={{ textAlign: 'center', marginBottom: isCompactLayout ? '18px' : '22px', flexShrink: 0 }}>
      {showWelcome && (
        <h1 style={{
          margin: '0 0 6px 0',
          color: theme.canvas.brandText,
          fontSize: isCompactLayout ? '1.25rem' : '1.45rem',
          fontWeight: '600',
          fontFamily: "'EmOne', sans-serif"
        }}>
          Welcome to Redstring
        </h1>
      )}
      <h2 style={{
        margin: 0,
        color: theme.canvas.textPrimary,
        fontSize: isCompactLayout ? '0.85rem' : '1.05rem',
        fontWeight: 'bold',
        fontFamily: "'EmOne', sans-serif"
      }}>
        {signedIn ? "You're signed in" : 'Create an account?'}
      </h2>
    </div>
  );

  const message = error || (notice?.type === 'error' ? notice.text : null);

  return (
    <>
      {backButton}
      {heading}
      <div style={{ flexShrink: 0, overflowY: 'auto', minHeight: 0 }}>
        {busy === 'finishing' ? (
          hubCard({ icon: null, title: 'Finishing sign-in…', description: 'One moment.' })
        ) : signedIn ? (
          hubCard({
            icon: <CheckCircle size={22} />,
            title: me.user?.name || me.user?.email || 'Signed in',
            description: `${me.plan?.name || 'Free'} plan. Manage it any time in Settings → Account.`
          })
        ) : (
          <>
            {hubCard({
              icon: null,
              title: 'Optional',
              description: 'An account keeps your universes in Redstring Cloud, on every device. Skip it and Redstring works exactly as it does without one. You can sign in later from Settings.',
              children: hubActions(
                <>
                  {providers.map((provider) => (
                    <PanelIconButton
                      key={provider}
                      label={busy === 'signing-in' ? 'Opening…' : `Continue with ${PROVIDER_NAMES[provider]}`}
                      labelFontSize={14}
                      variant="outline"
                      disabled={busy === 'signing-in'}
                      onClick={() => signIn(provider)}
                      style={{ ...hubButtonStyle, padding: '9px 14px' }}
                    />
                  ))}
                </>
              )
            })}
            {message && (
              <div role="alert" style={{ display: 'flex', gap: 6, alignItems: 'center', color: theme.canvas.textPrimary, fontSize: '0.8rem', marginBottom: 10, fontFamily: "'EmOne', sans-serif" }}>
                <AlertCircle size={14} /> {message}
              </div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: isCompactLayout ? '1fr' : 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
              {plans.map((plan) => (
                <div key={plan.id} style={{ minWidth: 0 }}>
                  {hubCard({
                    icon: null,
                    title: `${plan.name} · ${priceLabel(plan)}`,
                    description: [planSummary(plan), planExtra(plan)].filter(Boolean).join('. ')
                  })}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
      <div style={{ marginTop: isCompactLayout ? '14px' : '18px', flexShrink: 0 }}>
        {primaryCta({ label: signedIn ? 'Continue' : 'Continue without an account', onClick: onContinue, large: true })}
      </div>
    </>
  );
};

export default AccountStep;
