/** Small formatting helpers shared by the Account page and the onboarding step. */
import { formatLimit } from '../../utils/formatBytes.js';

export const PROVIDER_NAMES = { google: 'Google', github: 'GitHub' };

/** Used only until the server's /v1/config answers, so the cards never jump. */
export const FALLBACK_PLANS = [
  { id: 'free', name: 'Free', max_universes: 1, max_bytes: 50 * 1024 * 1024, price_label: 'Free', for_sale: true },
  { id: 'cloud', name: 'Cloud', max_universes: null, max_bytes: 5 * 1024 * 1024 * 1024, price_label: '$5 a month', for_sale: false },
  { id: 'pro', name: 'Pro', max_universes: null, max_bytes: 10 * 1024 * 1024 * 1024, price_label: null, for_sale: false },
];

export const planSummary = (plan) => {
  const universes = plan.max_universes == null ? 'Unlimited universes' : plan.max_universes === 1 ? '1 universe' : `${plan.max_universes} universes`;
  return `${universes}, up to ${formatLimit(plan.max_bytes)}`;
};

export const planExtra = (plan) => (plan.id === 'pro' ? 'AI features coming later' : null);

export const priceLabel = (plan) => plan.price_label || 'Price coming soon';

/** "Cloud · $5 a month", or just "Free" when the price would only repeat the name. */
export const planTitle = (plan) => {
  const price = priceLabel(plan);
  return price.toLowerCase() === String(plan.name).toLowerCase() ? plan.name : `${plan.name} · ${price}`;
};
