import React, { useCallback, useEffect, useState } from 'react';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import ActionRow from './ActionRow.jsx';
import useAccountStore from '../../services/accounts/accountStore.js';
import { accountsEnabled } from '../../services/accounts/accountsConfig.js';
import {
  startSignIn, refreshAccount, signOut, linkProvider, unlinkProvider, deleteAccount,
  startCheckout, openBillingPortal, listCloudUniverses,
  deleteCloudCopy, cloudSlugFor, loadConfig
} from '../../services/accounts/accountsClient.js';
import { describeAccountError } from '../../services/accounts/accountReturn.js';
import { PROVIDER_NAMES, FALLBACK_PLANS, planSummary, planExtra, planTitle } from '../accounts/accountText.js';
import { formatBytes, formatLimit } from '../../utils/formatBytes.js';
import useGraphStore from '../../store/graphStore.js';
import universeBackend from '../../services/universeBackend.js';
import { askConfirm, hasAppDialogHost } from '../shared/appDialogs.js';
import CloudLimitPanel from './CloudLimitPanel.jsx';
import NewUniverseHomeRow from './NewUniverseHomeRow.jsx';
import { attachCloud, pushCloudNow, openCloudUniverse, prepareSignOut, closeCloudUniversesForSignOut } from '../../services/accounts/cloudSlot.js';

/**
 * Settings → Account: the Redstring account on this device, if any.
 *
 * Accounts are optional. Without one, Redstring works exactly as before: files
 * on this device and Git repositories. An account adds Redstring Cloud storage
 * and the paid plans. In a build with no accounts server (VITE_ACCOUNTS_URL
 * unset) this page only says so.
 */

const button = (label, onClick, { disabled = false, active = false } = {}) => (
  <PanelIconButton
    label={label}
    labelFontSize={11}
    variant="outline"
    active={active}
    disabled={disabled}
    onClick={onClick}
    style={{ padding: '5px 12px', flexShrink: 0 }}
  />
);

const Row = ({ title, description, children }) => (
  <div className="settings-row">
    <div className="settings-row-label">
      {title}
      {description && <div className="settings-row-description">{description}</div>}
    </div>
    {children}
  </div>
);

/**
 * Signing out on purpose asks what happens to this account's cloud universes
 * on this device: keep them here, closed until you sign back in, or remove
 * them from this device (their cloud copies stay). Nothing is asked when there
 * are none. Closing the question without choosing keeps you signed in.
 */
export async function signOutHere({ everywhere = false, backend = universeBackend } = {}) {
  const { universes, unsent } = await prepareSignOut(backend);
  // With nowhere to ask (no dialog host), keep: it's the choice that loses nothing.
  if (universes.length && !hasAppDialogHost()) {
    await closeCloudUniversesForSignOut(backend, { remove: false });
  } else if (universes.length) {
    const count = universes.length === 1 ? `“${universes[0].name}”` : `${universes.length} universes`;
    const keep = await askConfirm({
      title: 'Keep your cloud universes on this device?',
      message: `${count} saved in Redstring Cloud ${universes.length === 1 ? 'is' : 'are'} on this device. Kept, ${universes.length === 1 ? 'it closes and opens' : 'they close and open'} again when you sign back in. Removed, ${universes.length === 1 ? 'its copy here is' : 'their copies here are'} deleted and the cloud copies stay.`,
      confirmLabel: 'Keep on this device',
      cancelLabel: 'Remove from this device',
      dismissed: null
    });
    if (keep === null) return { cancelled: true };
    if (keep === false) {
      const lost = unsent.length
        ? ` ${unsent.map((u) => `“${u.name}”`).join(', ')} ${unsent.length === 1 ? 'has' : 'have'} changes that haven't reached the cloud, and those are lost.`
        : '';
      const sure = await askConfirm({
        title: `Remove ${count} from this device?`,
        message: `The copies in Redstring Cloud stay, and a linked local file stays where it is.${lost}`,
        confirmLabel: 'Remove and sign out',
        variant: 'danger'
      });
      if (sure !== true) return { cancelled: true };
    }
    await closeCloudUniversesForSignOut(backend, { remove: keep === false });
  }
  await signOut({ everywhere });
  return { signedOut: true };
}

const errorText = (error) => {
  switch (error?.code) {
    case 'network_error': return "Couldn't reach Redstring accounts. Check your connection.";
    case 'last_sign_in_method': return "That's your only way to sign in, so it can't be removed.";
    case 'use_billing_portal': return 'You already have a plan. Change it from Manage billing.';
    case 'billing_unavailable': return "Payments aren't set up on this server yet.";
    case 'universe_limit': return 'Your plan has room for one universe. Upgrade for more, or delete the one in the cloud.';
    case 'storage_limit': return "That's more than your plan's storage.";
    case 'file_too_large': return 'That universe is too large to upload in one piece yet.';
    case 'over_limit': return "You're over your plan's limits, so uploads are paused. Free up space or upgrade.";
    case 'upload_in_progress': return 'Another upload is still running. Try again in a moment.';
    case 'changed_elsewhere': return 'The cloud copy changed on another device since this one last saw it. Open it first, then upload.';
    case 'no_universe': return 'Open a universe first.';
    case 'cloud_name_taken': return 'Your cloud already has a universe with that name.';
    case 'empty_refused': return 'This universe is empty, so it was not saved over the cloud copy.';
    case 'universe_locked': return "This universe is read-only in the cloud since your plan changed. Pick it to keep, or save it to a file.";
    case 'keep_limit': return 'Your plan keeps no more cloud universes than that.';
    case 'not_over_limit': return 'Your plan has room for all your cloud universes again.';
    case 'other_account': return 'This universe is saved in another Redstring account. Make a copy of it to save it to yours.';
    case 'owner_unknown': return "This universe was linked before Redstring recorded whose cloud it is. Turn its cloud slot off, then save it here again.";
    case 'blocked_url': return "Redstring won't open that address.";
    case 'rate_limited': return 'Too many tries. Wait a minute and try again.';
    default: return describeAccountError(error?.code);
  }
};

const SignedOut = ({ providers, plans, onError }) => (
  <>
    <div className="settings-section-subtitle">Sign in</div>
    <div className="settings-row-description" style={{ marginBottom: 10 }}>
      An account is optional. It keeps universes in Redstring Cloud so they follow you to every device.
      Without one, everything works as it does now.
    </div>
    {providers.map((provider) => (
      <Row key={provider} title={`Continue with ${PROVIDER_NAMES[provider]}`}>
        {button('Sign in', () => startSignIn(provider, { from: 'settings' }).catch(onError))}
      </Row>
    ))}
    {providers.length === 0 && (
      <div className="settings-row-description">Sign-in isn't available on this server yet.</div>
    )}
    <hr className="settings-section-divider" />
    <div className="settings-section-subtitle">Plans</div>
    {plans.map((plan) => (
      <Row key={plan.id} title={planTitle(plan)} description={[planSummary(plan), planExtra(plan)].filter(Boolean).join('. ')} />
    ))}
  </>
);

const AccountSection = () => {
  const status = useAccountStore((s) => s.status);
  const me = useAccountStore((s) => s.me);
  const config = useAccountStore((s) => s.config);
  const notice = useAccountStore((s) => s.notice);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null);
  const [cloud, setCloud] = useState(null);
  const [replaceSlug, setReplaceSlug] = useState(null);

  const enabled = accountsEnabled();
  const onError = useCallback((err) => setError(errorText(err)), []);

  const loadCloud = useCallback(() => {
    listCloudUniverses().then(setCloud).catch(() => setCloud(null));
  }, []);

  useEffect(() => {
    if (!enabled) return;
    if (!config) loadConfig().catch(() => {});
    refreshAccount();
  }, [enabled]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (status === 'signed-in') loadCloud();
    else setCloud(null);
  }, [status, me?.usage?.universes, loadCloud]);

  const run = async (name, fn) => {
    setBusy(name);
    setError(null);
    try {
      await fn();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(null);
    }
  };

  if (!enabled) {
    return (
      <div>
        <div className="settings-row-description">
          Redstring accounts aren't set up in this build. You don't need one: universes stay on this device
          or in your own Git repository, exactly as before.
        </div>
      </div>
    );
  }

  const plans = config?.plans || FALLBACK_PLANS;
  const providers = config?.providers || ['google', 'github'];
  const banner = error || notice?.text;
  const bannerIsError = !!error || notice?.type === 'error';

  const bannerEl = banner && (
    <div
      role={bannerIsError ? 'alert' : 'status'}
      className="settings-row-description"
      style={{ marginBottom: 10, color: bannerIsError ? '#b3261e' : undefined }}
    >
      {banner}
    </div>
  );

  if (status === 'idle' || (status === 'loading' && !me)) {
    return <div className="settings-row-description">Checking your account…</div>;
  }

  if (status !== 'signed-in' || !me) {
    return (
      <div>
        {bannerEl}
        <SignedOut providers={providers} plans={plans} onError={onError} />
      </div>
    );
  }

  const { user, identities = [], plan, usage } = me;
  const linked = new Set(identities.map((i) => i.provider));
  // Too many universes after a downgrade has its own panel (CloudLimitPanel); this is for space.
  const overLimit = usage.bytes > plan.max_bytes || (!me?.over_limit && plan.max_universes != null && usage.universes > plan.max_universes);
  const canBuy = config?.billing && plan.id === 'free';
  const activeUniverse = universeBackend.getActiveUniverse?.();
  const activeCloud = activeUniverse?.cloud?.enabled ? activeUniverse.cloud : null;

  // Turns on the universe's Redstring Cloud slot, so it keeps saving there.
  const uploadActive = () => run('upload', async () => {
    if (!activeUniverse) throw Object.assign(new Error('none'), { code: 'no_universe' });
    const state = useGraphStore.getState();
    const result = activeCloud
      ? await pushCloudNow(universeBackend, activeUniverse.slug, state)
      : await attachCloud(universeBackend, activeUniverse.slug, state, { replace: replaceSlug === activeUniverse.slug });
    if (result?.exists) {
      // Two names can share a cloud spot ("My Map" and "my-map"): ask before replacing the other one.
      setReplaceSlug(activeUniverse.slug);
      return;
    }
    setReplaceSlug(null);
    const failed = result && !result.ok && (result.error || (['other_account', 'owner_unknown'].includes(result.skipped) && result.skipped));
    if (failed) throw Object.assign(new Error(failed), { code: failed });
    loadCloud();
  });
  const replaceName = replaceSlug && activeUniverse && replaceSlug === activeUniverse.slug
    ? cloud?.find((u) => u.slug === cloudSlugFor(activeUniverse.name || activeUniverse.slug))?.name
    : null;

  return (
    <div>
      {bannerEl}
      <Row title={user.name || user.email || 'Signed in'} description={user.email && user.name ? user.email : null}>
        {button('Refresh', () => run('refresh', refreshAccount), { disabled: !!busy })}
      </Row>

      <hr className="settings-section-divider" />
      <div className="settings-section-subtitle">Plan</div>
      <Row
        title={`${plan.name}${plan.status === 'past_due' ? ' (payment due)' : ''}`}
        description={`${formatBytes(usage.bytes) || '0 MB'} of ${formatLimit(plan.max_bytes)} used · ${usage.universes} ${usage.universes === 1 ? 'universe' : 'universes'}${plan.max_universes != null ? ` of ${plan.max_universes}` : ''}${plan.renews_at ? ` · renews ${new Date(plan.renews_at).toLocaleDateString()}` : ''}`}
      >
        {plan.has_billing_account && config?.billing && button('Manage billing', () => run('portal', openBillingPortal), { disabled: !!busy })}
      </Row>
      {overLimit && (
        <div role="alert" className="settings-row-description" style={{ marginBottom: 10 }}>
          You're over this plan's limits. Your cloud universes can still be downloaded, but uploads are paused until
          you free up space or upgrade.
        </div>
      )}
      <CloudLimitPanel me={me} onError={(err) => setError(errorText(err))} />
      {canBuy && plans.filter((p) => p.id !== 'free').map((p) => (
        <Row key={p.id} title={planTitle(p)} description={[planSummary(p), planExtra(p)].filter(Boolean).join('. ')}>
          {button(p.for_sale ? `Get ${p.name}` : 'Not yet', () => run(`buy-${p.id}`, () => startCheckout(p.id)), { disabled: !p.for_sale || !!busy })}
        </Row>
      ))}

      <hr className="settings-section-divider" />
      <div className="settings-section-subtitle">Redstring Cloud</div>
      <NewUniverseHomeRow me={me} />
      <Row
        title={activeCloud ? 'The open universe saves to the cloud' : 'Save the open universe to the cloud'}
        description={!activeUniverse
          ? 'Open a universe first.'
          : replaceName
            ? `“${replaceName}” in your cloud uses the same spot. Press Replace to save over it.`
            : activeCloud
              ? `“${activeUniverse.name || activeUniverse.slug}” keeps a copy in your cloud as you work.`
              : `Keeps a copy of “${activeUniverse.name || activeUniverse.slug}” in your cloud as you work.`}
      >
        {button(busy === 'upload' ? 'Saving…' : replaceName ? 'Replace' : activeCloud ? 'Save now' : 'Save to cloud', uploadActive, { disabled: !activeUniverse || !!busy })}
      </Row>
      {cloud && cloud.length === 0 && (
        <div className="settings-row-description">Nothing in the cloud yet.</div>
      )}
      {cloud && cloud.map((u) => (
        <div className="settings-row" key={u.slug} data-cloud-universe={u.slug}>
          <div className="settings-row-label">
            {u.name || u.slug}
            <div className="settings-row-description">{formatBytes(u.size_bytes)} · updated {new Date(u.updated_at).toLocaleString()}</div>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            {button('Open', () => run(`open-${u.slug}`, () => openCloudUniverse(universeBackend, u.slug, u.name || u.slug)), { disabled: !!busy })}
            {button(busy === `del-${u.slug}` ? 'Deleting…' : 'Delete', () => run(`del-${u.slug}`, async () => {
              await deleteCloudCopy(u.slug);
              loadCloud();
            }), { disabled: !!busy })}
          </div>
        </div>
      ))}

      <hr className="settings-section-divider" />
      <div className="settings-section-subtitle">Sign-in methods</div>
      {providers.map((provider) => (
        <Row
          key={provider}
          title={PROVIDER_NAMES[provider]}
          description={linked.has(provider)
            ? (identities.find((i) => i.provider === provider)?.login || identities.find((i) => i.provider === provider)?.email || 'Linked')
            : 'Not linked'}
        >
          {linked.has(provider)
            ? button('Unlink', () => run(`unlink-${provider}`, () => unlinkProvider(provider)), { disabled: !!busy || linked.size < 2 })
            : button('Link', () => run(`link-${provider}`, () => linkProvider(provider)), { disabled: !!busy })}
        </Row>
      ))}
      <div className="settings-row-description" style={{ marginBottom: 10 }}>
        Signing in with GitHub only shares your name and email. To save universes to a GitHub repository,
        connect GitHub from the Universes panel.
      </div>

      <hr className="settings-section-divider" />
      <div className="settings-section-subtitle">Signing out</div>
      <ActionRow title="Sign out" description="On this device only." actionLabel="Sign out" busy={busy === 'signout'} onClick={() => run('signout', () => signOutHere())} />
      <ActionRow title="Sign out everywhere" description="Ends every session, on every device." actionLabel="Sign out all" confirmLabel="Sure?" busy={busy === 'signout-all'} onClick={() => run('signout-all', () => signOutHere({ everywhere: true }))} />
      <ActionRow
        title="Delete account"
        description="Deletes your account and every universe in Redstring Cloud, and cancels any plan. Universes on this device or in Git aren't touched."
        actionLabel="Delete"
        confirmLabel="Delete forever?"
        busy={busy === 'delete'}
        onClick={() => run('delete', deleteAccount)}
      />
    </div>
  );
};

export default AccountSection;
