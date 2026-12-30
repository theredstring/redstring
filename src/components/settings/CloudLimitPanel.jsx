/**
 * Settings › Account, after a downgrade leaves more cloud universes than the
 * plan holds: pick the universe that keeps Redstring Cloud, and save the
 * others to files on this device before their date. Also shows the account's
 * notices (the same ones that go by email) until they're dismissed.
 *
 * Everything here comes from the server's /v1/me answer; the app never works
 * out a limit or a date itself.
 */
import React, { useState } from 'react';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import { keepCloudUniverse, dismissNotice } from '../../services/accounts/accountsClient.js';
import { saveCloudUniverseToNewFile } from '../../services/accounts/cloudSlot.js';
import universeBackend from '../../services/universeBackend.js';

const day = (ms) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : 'soon');

const NOTICE_TEXT = {
  locked: (date) => `Your plan now holds fewer cloud universes than you have. Pick the one that keeps Redstring Cloud below. The others are read-only and will be deleted on ${date}.`,
  deletion_month: (date) => `Your read-only cloud universes will be deleted on ${date}, in about a month. Save any you want to a file first.`,
  deletion_week: (date) => `Your read-only cloud universes will be deleted on ${date}, in about a week. Save any you want to a file first.`
};

const small = (label, onClick, disabled) => (
  <PanelIconButton label={label} labelFontSize={11} variant="outline" disabled={disabled} onClick={onClick} style={{ padding: '5px 12px', flexShrink: 0 }} />
);

export default function CloudLimitPanel({ me, onError = () => {} }) {
  const [busy, setBusy] = useState(null);
  const over = me?.over_limit || null;
  const notices = Array.isArray(me?.notices) ? me.notices : [];
  if (!over && !notices.length) return null;

  const run = async (key, fn) => {
    if (busy) return;
    setBusy(key);
    try { await fn(); } catch (error) { onError(error); } finally { setBusy(null); }
  };
  const limit = me?.plan?.max_universes;
  const kept = new Set(over?.kept || []);
  const universes = [
    ...(over?.kept || []).map((slug) => ({ slug, name: slug, kept: true })),
    ...(over?.locked || []).map((u) => ({ slug: u.slug, name: u.name || u.slug, kept: false }))
  ].filter((u, i, all) => all.findIndex((x) => x.slug === u.slug) === i);

  return (
    <div data-cloud-limit="" style={{ marginBottom: 10 }}>
      {notices.map((n) => (
        <div key={n.id} role="alert" className="settings-row" data-notice={n.kind}>
          <div className="settings-row-label">
            <div className="settings-row-description">{(NOTICE_TEXT[n.kind] || NOTICE_TEXT.locked)(day(n.delete_after))}</div>
          </div>
          {small('OK', () => run(`n-${n.id}`, () => dismissNotice(n.id)), !!busy)}
        </div>
      ))}
      {over && (
        <>
          <div className="settings-row-description" style={{ margin: '6px 0' }}>
            {kept.size
              ? `Your plan holds ${limit === 1 ? 'one cloud universe' : `${limit} cloud universes`}. The others are read-only until ${day(over.delete_after)}, then they're deleted. Upgrading again unlocks them.`
              : `Your plan holds ${limit === 1 ? 'one cloud universe' : `${limit} cloud universes`}. Pick the one that keeps Redstring Cloud; until you do, none of them save. The others stay read-only until ${day(over.delete_after)}.`}
          </div>
          {universes.map((u) => (
            <div key={u.slug} className="settings-row" data-limit-universe={u.slug} data-kept={u.kept ? 'true' : 'false'}>
              <div className="settings-row-label">
                {u.name}
                <div className="settings-row-description">{u.kept ? 'Keeps Redstring Cloud' : `Read-only until ${day(over.delete_after)}`}</div>
              </div>
              {!u.kept && small('Keep this one', () => run(`k-${u.slug}`, () => keepCloudUniverse(u.slug)), !!busy)}
              {!u.kept && small('Save to a file', () => run(`f-${u.slug}`, () => saveCloudUniverseToNewFile(universeBackend, u.slug, u.name)), !!busy)}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
