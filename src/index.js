// Handover marketplace backend — Express (ESM) + Supabase + Stripe.
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import Stripe from 'stripe';

import { supabase } from './db.js';
import { requireAuth } from './auth.js';
import { scoreCandidate, sellerMatchesFilter } from './match.js';

const PORT = Number(process.env.PORT || 8080);
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';
const BACKEND_URL = process.env.BACKEND_URL || `http://localhost:${PORT}`;
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

const DEPOSIT_AMOUNT_CENTS = Number(process.env.STRIPE_DEPOSIT_AMOUNT_CENTS || 500); // $5
const PREMIUM_AMOUNT_CENTS = 1000; // $10/month
const SELLER_PAYOUT_CENTS = 400; // $4 to seller per completed request

if (!STRIPE_SECRET_KEY) {
  throw new Error('STRIPE_SECRET_KEY must be set in the environment');
}

const stripe = new Stripe(STRIPE_SECRET_KEY);

const app = express();
app.disable('x-powered-by');

const allowedOrigins = [...new Set([FRONTEND_URL, 'http://localhost:3000'])];
app.use(cors({ origin: allowedOrigins }));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function getProfile(userId) {
  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// Fetches rows for a (potentially long) list of values in chunks to stay
// within PostgREST `.in()` limits.
async function fetchIn(table, column, values, select = '*') {
  const rows = [];
  const chunkSize = 100;
  for (let i = 0; i < values.length; i += chunkSize) {
    const chunk = values.slice(i, i + chunkSize);
    const { data, error } = await supabase.from(table).select(select).in(column, chunk);
    if (error) throw error;
    rows.push(...(data || []));
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Public routes
// ---------------------------------------------------------------------------
app.get('/health', (req, res) => res.json({ ok: true }));

// ---------------------------------------------------------------------------
// Stripe webhook — must read the raw body and verify the signature.
// Mounted before express.json() and before the auth guard.
// ---------------------------------------------------------------------------
app.post(
  '/api/stripe/webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    const signature = req.headers['stripe-signature'];
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, signature, STRIPE_WEBHOOK_SECRET);
    } catch (err) {
      return res.status(400).send(`Webhook signature verification failed: ${err.message}`);
    }

    try {
      await handleWebhookEvent(event);
    } catch (err) {
      console.error('webhook handling error:', err);
    }

    // Always acknowledge receipt.
    res.json({ received: true });
  },
);

async function handleWebhookEvent(event) {
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object;
      await handleDepositPaid(session);
      await handlePremiumSubscribed(session);
      break;
    }
    case 'account.updated': {
      const account = event.data.object;
      // Mark the Connect account as onboarded once charges/requirements enable payouts.
      if (account && account.id) {
        const { error } = await supabase
          .from('profiles')
          .update({ stripe_connect_onboarded: true })
          .eq('stripe_connect_account_id', account.id);
        if (error) console.error('account.updated update failed:', error.message);
      }
      break;
    }
    case 'customer.subscription.updated':
      await handleSubscriptionUpdated(event.data.object);
      break;
    case 'customer.subscription.deleted':
      await handleSubscriptionDeleted(event.data.object);
      break;
    case 'invoice.payment_failed':
      if (event.data.object && event.data.object.subscription) {
        await handleSubscriptionDeleted({ id: event.data.object.subscription });
      }
      break;
    default:
      break;
  }
}

async function handleDepositPaid(session) {
  const requestId = session.metadata && session.metadata.request_id;
  if (!requestId) return;

  const { data: request } = await supabase
    .from('requests')
    .select('*')
    .eq('id', requestId)
    .maybeSingle();
  if (!request || request.deposit_status === 'paid') return; // idempotent

  const paymentIntentId = session.payment_intent || null;

  const { error: updateErr } = await supabase
    .from('requests')
    .update({ deposit_status: 'paid', deposit_payment_intent_id: paymentIntentId })
    .eq('id', requestId);
  if (updateErr) {
    console.error('deposit request update failed:', updateErr.message);
    return;
  }

  const { error: txErr } = await supabase.from('transactions').insert({
    profile_id: request.requester_id,
    request_id: requestId,
    type: 'deposit',
    amount_cents: DEPOSIT_AMOUNT_CENTS,
    currency: 'usd',
    stripe_payment_intent_id: paymentIntentId,
    status: 'paid',
  });
  if (txErr) console.error('deposit transaction insert failed:', txErr.message);
}

async function handlePremiumSubscribed(session) {
  const profileId = session.metadata && session.metadata.profile_id;
  const subscriptionId = session.subscription;
  if (!profileId || !subscriptionId) return;

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', profileId)
    .maybeSingle();
  if (!profile || profile.stripe_subscription_id === subscriptionId) return; // idempotent

  const premiumUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  const { error: updateErr } = await supabase
    .from('profiles')
    .update({
      premium: true,
      premium_until: premiumUntil,
      stripe_subscription_id: subscriptionId,
    })
    .eq('id', profileId);
  if (updateErr) {
    console.error('premium profile update failed:', updateErr.message);
    return;
  }

  const { error: txErr } = await supabase.from('transactions').insert({
    profile_id: profileId,
    type: 'subscription',
    amount_cents: PREMIUM_AMOUNT_CENTS,
    currency: 'usd',
    stripe_subscription_id: subscriptionId,
    status: 'paid',
  });
  if (txErr) console.error('subscription transaction insert failed:', txErr.message);
}

// Keeps premium in sync with the Stripe subscription across renewals and
// cancellations. `past_due` (grace period) is intentionally left unchanged.
async function handleSubscriptionUpdated(subscription) {
  const status = subscription.status;
  const active = status === 'active' || status === 'trialing';
  const revoked = status === 'canceled' || status === 'unpaid' || status === 'incomplete_expired';
  if (!active && !revoked) return;

  const { data: profile } = await supabase
    .from('profiles')
    .select('id')
    .eq('stripe_subscription_id', subscription.id)
    .maybeSingle();
  if (!profile) return;

  const premiumUntil = subscription.current_period_end
    ? new Date(subscription.current_period_end * 1000).toISOString()
    : null;

  const update = active
    ? { premium: true, premium_until: premiumUntil }
    : { premium: false, premium_until: null, stripe_subscription_id: null };

  const { error } = await supabase.from('profiles').update(update).eq('id', profile.id);
  if (error) console.error('subscription update failed:', error.message);
}

async function handleSubscriptionDeleted(subscription) {
  const { error } = await supabase
    .from('profiles')
    .update({ premium: false, premium_until: null, stripe_subscription_id: null })
    .eq('stripe_subscription_id', subscription.id);
  if (error) console.error('subscription delete update failed:', error.message);
}

// ---------------------------------------------------------------------------
// JSON body parsing + auth for every other /api route.
// ---------------------------------------------------------------------------
app.use(express.json());
app.use('/api', requireAuth);

// ---------------------------------------------------------------------------
// /api/me
// ---------------------------------------------------------------------------
app.get('/api/me', async (req, res) => {
  try {
    const profile = await getProfile(req.user.id);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });
    res.json({ ...profile, wallet_cents: profile.balance_cents });
  } catch (err) {
    console.error('/api/me error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------------------------------------------------------------------------
// Stripe deposit checkout
// ---------------------------------------------------------------------------
app.post('/api/stripe/deposit-checkout', async (req, res) => {
  try {
    const { requestId } = req.body || {};
    if (!requestId) return res.status(400).json({ error: 'requestId is required' });

    const { data: request } = await supabase
      .from('requests')
      .select('*')
      .eq('id', requestId)
      .maybeSingle();
    if (!request) return res.status(404).json({ error: 'Request not found' });
    if (request.requester_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the requester can pay this deposit' });
    }
    if (request.deposit_status === 'paid') {
      return res.status(400).json({ error: 'Deposit already paid' });
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: DEPOSIT_AMOUNT_CENTS,
            product_data: { name: 'Handover request deposit' },
          },
        },
      ],
      metadata: { request_id: requestId },
      client_reference_id: requestId,
      success_url: `${FRONTEND_URL}/requests?deposit=success&request=${requestId}`,
      cancel_url: `${FRONTEND_URL}/post?deposit=cancel`,
    });

    // Store the checkout session id on the request (overwritten with the
    // payment intent id once the webhook confirms payment).
    const { error: updateErr } = await supabase
      .from('requests')
      .update({ deposit_payment_intent_id: session.id })
      .eq('id', requestId);
    if (updateErr) console.error('deposit session id store failed:', updateErr.message);

    res.json({ url: session.url });
  } catch (err) {
    console.error('/api/stripe/deposit-checkout error:', err.message);
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
});

// ---------------------------------------------------------------------------
// Stripe premium checkout (subscription)
// ---------------------------------------------------------------------------
app.post('/api/stripe/premium-checkout', async (req, res) => {
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: PREMIUM_AMOUNT_CENTS,
            recurring: { interval: 'month' },
            product_data: { name: 'Handover Seller Premium' },
          },
        },
      ],
      metadata: { profile_id: req.user.id },
      success_url: `${FRONTEND_URL}/premium?success=1`,
      cancel_url: `${FRONTEND_URL}/premium?cancel=1`,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('/api/stripe/premium-checkout error:', err.message);
    res.status(500).json({ error: 'Failed to create subscription checkout session' });
  }
});

// ---------------------------------------------------------------------------
// Stripe Connect account + onboarding link
// ---------------------------------------------------------------------------
app.post('/api/stripe/connect-account', async (req, res) => {
  try {
    const profile = await getProfile(req.user.id);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });

    let accountId = profile.stripe_connect_account_id;
    if (!accountId) {
      const account = await stripe.accounts.create({ type: 'express' });
      accountId = account.id;
      const { error: updateErr } = await supabase
        .from('profiles')
        .update({ stripe_connect_account_id: accountId })
        .eq('id', req.user.id);
      if (updateErr) {
        console.error('connect account id store failed:', updateErr.message);
        return res.status(500).json({ error: 'Failed to store Connect account' });
      }
    }

    const link = await stripe.accountLinks.create({
      account: accountId,
      refresh_url: `${FRONTEND_URL}/connect-return`,
      return_url: `${FRONTEND_URL}/connect-return`,
      type: 'account_onboarding',
    });

    res.json({ url: link.url });
  } catch (err) {
    console.error('/api/stripe/connect-account error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to create Connect account link' });
  }
});

// Syncs the seller's Connect onboarding status from Stripe (live), so the UI
// reflects reality even if the account.updated webhook was missed.
app.post('/api/stripe/connect-status', async (req, res) => {
  try {
    const profile = await getProfile(req.user.id);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });
    if (!profile.stripe_connect_account_id) return res.json({ onboarded: false });

    const account = await stripe.accounts.retrieve(profile.stripe_connect_account_id);
    const onboarded = !!(account.charges_enabled && account.details_submitted);

    if (onboarded && !profile.stripe_connect_onboarded) {
      const { error } = await supabase
        .from('profiles')
        .update({ stripe_connect_onboarded: true })
        .eq('id', req.user.id);
      if (error) console.error('connect-status update failed:', error.message);
    }

    res.json({ onboarded });
  } catch (err) {
    console.error('/api/stripe/connect-status error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to check Connect status' });
  }
});

// Unlinks the seller's Stripe Connect account (so they can reconnect later).
app.post('/api/stripe/disconnect', async (req, res) => {
  try {
    const { error } = await supabase
      .from('profiles')
      .update({ stripe_connect_account_id: null, stripe_connect_onboarded: false })
      .eq('id', req.user.id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true });
  } catch (err) {
    console.error('/api/stripe/disconnect error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to disconnect' });
  }
});

// ---------------------------------------------------------------------------
// Stripe payout — extract wallet balance to the seller's Connect account.
// ---------------------------------------------------------------------------
app.post('/api/stripe/payout', async (req, res) => {
  try {
    const profile = await getProfile(req.user.id);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });

    const amount = profile.balance_cents || 0;
    if (amount <= 0) return res.status(400).json({ error: 'No balance to withdraw' });
    if (!profile.stripe_connect_account_id) {
      return res.status(400).json({ error: 'Stripe Connect account not set up' });
    }

    const transfer = await stripe.transfers.create({
      amount,
      currency: 'usd',
      destination: profile.stripe_connect_account_id,
    });

    await supabase.from('profiles').update({ balance_cents: 0 }).eq('id', req.user.id);

    const { error: txErr } = await supabase.from('transactions').insert({
      profile_id: req.user.id,
      type: 'payout',
      amount_cents: -amount,
      currency: 'usd',
      stripe_transfer_id: transfer.id,
      status: 'withdrawn',
    });
    if (txErr) console.error('payout transaction insert failed:', txErr.message);

    res.json({ transferred_cents: amount });
  } catch (err) {
    console.error('/api/stripe/payout error:', err.message);
    res.status(500).json({ error: err.message || 'Payout failed' });
  }
});

// ---------------------------------------------------------------------------
// Auto-match suggestions
// ---------------------------------------------------------------------------
app.post('/api/match/suggest', async (req, res) => {
  try {
    const { requestId, excludeSellerIds } = req.body || {};
    if (!requestId) return res.status(400).json({ error: 'requestId is required' });

    const { data: request } = await supabase
      .from('requests')
      .select('*')
      .eq('id', requestId)
      .maybeSingle();
    if (!request) return res.status(404).json({ error: 'Request not found' });

    const exclude = new Set(excludeSellerIds || []);

    const { data: sellers, error: sellersErr } = await supabase
      .from('profiles')
      .select('*')
      .eq('is_seller', true)
      .eq('seller_active', true);
    if (sellersErr) return res.status(500).json({ error: sellersErr.message });

    const candidates = (sellers || []).filter(
      (seller) => !exclude.has(seller.id) && sellerMatchesFilter(seller.seller_tags, request.tags),
    );
    if (candidates.length === 0) return res.json([]);

    const ids = candidates.map((s) => s.id);
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const [reviews, recentMatches] = await Promise.all([
      fetchIn('reviews', 'to_id', ids, 'to_id, rating'),
      fetchIn('matches', 'seller_id', ids, 'seller_id, created_at'),
    ]);

    const ratingSum = {};
    const ratingCount = {};
    for (const review of reviews) {
      ratingSum[review.to_id] = (ratingSum[review.to_id] || 0) + Number(review.rating || 0);
      ratingCount[review.to_id] = (ratingCount[review.to_id] || 0) + 1;
    }
    const avgRating = (id) => (ratingCount[id] ? ratingSum[id] / ratingCount[id] : 0);

    const matchesBySeller = {};
    for (const match of recentMatches) {
      if (match.created_at && match.created_at >= sevenDaysAgo) {
        matchesBySeller[match.seller_id] = (matchesBySeller[match.seller_id] || 0) + 1;
      }
    }

    const scored = candidates.map((seller) =>
      scoreCandidate(request, seller, {
        rating: avgRating(seller.id),
        matchesLast7Days: matchesBySeller[seller.id] || 0,
      }),
    );

    scored.sort((a, b) => b.score - a.score);
    res.json(scored.slice(0, 10));
  } catch (err) {
    console.error('/api/match/suggest error:', err.message);
    res.status(500).json({ error: 'Failed to suggest sellers' });
  }
});

// ---------------------------------------------------------------------------
// Match lifecycle
// ---------------------------------------------------------------------------
app.post('/api/match/create', async (req, res) => {
  try {
    const { requestId, sellerId } = req.body || {};
    const source = (req.body && req.body.source) === 'auto_match' ? 'auto_match' : 'active_search';
    if (!requestId || !sellerId) {
      return res.status(400).json({ error: 'requestId and sellerId are required' });
    }

    const { data: request } = await supabase
      .from('requests')
      .select('*')
      .eq('id', requestId)
      .maybeSingle();
    if (!request) return res.status(404).json({ error: 'Request not found' });

    const { data: seller } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', sellerId)
      .maybeSingle();
    if (!seller || !seller.is_seller) {
      return res.status(400).json({ error: 'Seller not found or not a seller' });
    }

    // Both active_search and auto_match are requester-initiated: the requester
    // picks/confirms a seller, and the seller must then confirm to activate the
    // match. (Sellers never initiate — they only wait to be matched.)
    if (req.user.id !== request.requester_id) {
      return res.status(403).json({ error: 'Only the requester can initiate a match' });
    }

    const { data: existing } = await supabase
      .from('matches')
      .select('*')
      .eq('request_id', requestId)
      .eq('seller_id', sellerId)
      .maybeSingle();
    if (existing) return res.status(409).json({ error: 'A match already exists for this request and seller' });

    const status = 'pending_seller_confirm';

    const { data: created, error: createErr } = await supabase
      .from('matches')
      .insert({
        request_id: requestId,
        requester_id: request.requester_id,
        seller_id: sellerId,
        source,
        status,
      })
      .select()
      .single();
    if (createErr) return res.status(500).json({ error: createErr.message });

    // The request stays 'open' until the seller confirms and activates the match.
    res.json(created);
  } catch (err) {
    console.error('/api/match/create error:', err.message);
    res.status(500).json({ error: 'Failed to create match' });
  }
});

app.post('/api/match/:id/confirm', async (req, res) => {
  try {
    const { id } = req.params;
    const { data: match } = await supabase.from('matches').select('*').eq('id', id).maybeSingle();
    if (!match) return res.status(404).json({ error: 'Match not found' });

    const isRequester = match.requester_id === req.user.id;
    const isSeller = match.seller_id === req.user.id;
    if (!isRequester && !isSeller) return res.status(403).json({ error: 'Not a participant in this match' });

    const canConfirm = match.status === 'pending_seller_confirm' && isSeller;
    if (!canConfirm) {
      return res.status(400).json({ error: `Cannot confirm a match in status "${match.status}"` });
    }

    const { data: updated } = await supabase
      .from('matches')
      .update({ status: 'matched', matched_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();

    const { error: reqErr } = await supabase
      .from('requests')
      .update({ status: 'in_progress' })
      .eq('id', match.request_id);
    if (reqErr) console.error('request in_progress update failed:', reqErr.message);

    // Reject any other still-pending matches for the same request so only one
    // seller ends up activated.
    const { error: otherErr } = await supabase
      .from('matches')
      .update({ status: 'rejected' })
      .eq('request_id', match.request_id)
      .eq('status', 'pending_seller_confirm')
      .neq('id', id);
    if (otherErr) console.error('reject other pending matches failed:', otherErr.message);

    res.json(updated);
  } catch (err) {
    console.error('/api/match/:id/confirm error:', err.message);
    res.status(500).json({ error: 'Failed to confirm match' });
  }
});

app.post('/api/match/:id/reject', async (req, res) => {
  try {
    const { id } = req.params;
    const { data: match } = await supabase.from('matches').select('*').eq('id', id).maybeSingle();
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (match.requester_id !== req.user.id && match.seller_id !== req.user.id) {
      return res.status(403).json({ error: 'Not a participant in this match' });
    }

    const { data: updated } = await supabase
      .from('matches')
      .update({ status: 'rejected' })
      .eq('id', id)
      .select()
      .single();

    res.json(updated);
  } catch (err) {
    console.error('/api/match/:id/reject error:', err.message);
    res.status(500).json({ error: 'Failed to reject match' });
  }
});

app.post('/api/match/:id/complete', async (req, res) => {
  try {
    const { id } = req.params;
    const { data: match } = await supabase.from('matches').select('*').eq('id', id).maybeSingle();
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (match.requester_id !== req.user.id && match.seller_id !== req.user.id) {
      return res.status(403).json({ error: 'Not a participant in this match' });
    }

    // Idempotent: if already completed, return as-is and never credit again.
    if (match.status === 'completed') return res.json(match);
    if (match.status !== 'matched') {
      return res.status(400).json({ error: `Cannot complete a match in status "${match.status}"` });
    }

    const isRequester = match.requester_id === req.user.id;
    const flag = isRequester ? { completed_by_requester: true } : { completed_by_seller: true };

    const { data: flagged } = await supabase
      .from('matches')
      .update(flag)
      .eq('id', id)
      .select()
      .single();

    // Atomically transition to completed only when BOTH parties have marked done.
    // The `status = 'matched'` guard ensures exactly one caller wins this
    // transition, which is what makes the $4 credit idempotent.
    const now = new Date().toISOString();
    const { data: completedRows } = await supabase
      .from('matches')
      .update({ status: 'completed', completed_at: now })
      .eq('id', id)
      .eq('status', 'matched')
      .eq('completed_by_requester', true)
      .eq('completed_by_seller', true)
      .select();

    const completedMatch = completedRows && completedRows[0];
    if (completedMatch) {
      // Mark the request completed and credit the seller once.
      const { error: reqErr } = await supabase
        .from('requests')
        .update({ status: 'completed' })
        .eq('id', match.request_id);
      if (reqErr) console.error('request completed update failed:', reqErr.message);

      const { data: seller } = await supabase
        .from('profiles')
        .select('balance_cents')
        .eq('id', match.seller_id)
        .maybeSingle();
      const newBalance = (seller && seller.balance_cents ? seller.balance_cents : 0) + SELLER_PAYOUT_CENTS;
      await supabase
        .from('profiles')
        .update({ balance_cents: newBalance })
        .eq('id', match.seller_id);

      const { error: txErr } = await supabase.from('transactions').insert({
        profile_id: match.seller_id,
        request_id: match.request_id,
        type: 'payout',
        amount_cents: SELLER_PAYOUT_CENTS,
        currency: 'usd',
        status: 'credited',
      });
      if (txErr) console.error('seller credit transaction insert failed:', txErr.message);

      return res.json(completedMatch);
    }

    res.json(flagged);
  } catch (err) {
    console.error('/api/match/:id/complete error:', err.message);
    res.status(500).json({ error: 'Failed to complete match' });
  }
});

// ---------------------------------------------------------------------------
// Refund requests
// ---------------------------------------------------------------------------
const ADMIN_EMAILS = ['melodyk@umich.edu', 'zhaotianlin6015@gmail.com'];

app.post('/api/refund/request', async (req, res) => {
  try {
    const { requestId, reason } = req.body || {};
    if (!requestId) return res.status(400).json({ error: 'requestId is required' });

    const { data: request } = await supabase
      .from('requests')
      .select('*')
      .eq('id', requestId)
      .maybeSingle();
    if (!request) return res.status(404).json({ error: 'Request not found' });
    if (request.requester_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the requester can request a refund' });
    }

    const { data: refundRequest, error: insertErr } = await supabase
      .from('refund_requests')
      .insert({
        request_id: requestId,
        requester_id: req.user.id,
        reason: reason || null,
        status: 'pending',
      })
      .select()
      .single();
    if (insertErr) return res.status(500).json({ error: insertErr.message });

    const { error: reqErr } = await supabase
      .from('requests')
      .update({ refund_requested: true, refund_reason: reason || null, refund_status: 'pending' })
      .eq('id', requestId);
    if (reqErr) console.error('request refund flag update failed:', reqErr.message);

    console.log(
      `Refund requested for request ${requestId} by ${req.user.id}. ` +
        `Manual review by admins: ${ADMIN_EMAILS.join(', ')}`,
    );

    res.json({
      refund_request: refundRequest,
      note: `Refund requests are reviewed manually by admins (${ADMIN_EMAILS.join(', ')}).`,
    });
  } catch (err) {
    console.error('/api/refund/request error:', err.message);
    res.status(500).json({ error: 'Failed to create refund request' });
  }
});

app.post('/api/refund/:requestId/approve', async (req, res) => {
  try {
    if (!ADMIN_EMAILS.includes((req.user.email || '').toLowerCase())) {
      return res.status(403).json({ error: 'Only admins can review refunds' });
    }
    const { requestId } = req.params;

    const { data: refundRequest } = await supabase
      .from('refund_requests')
      .select('*')
      .eq('request_id', requestId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!refundRequest) return res.status(404).json({ error: 'Refund request not found' });

    const { data: request } = await supabase
      .from('requests')
      .select('*')
      .eq('id', requestId)
      .maybeSingle();
    if (!request) return res.status(404).json({ error: 'Request not found' });

    // Refund the original Stripe payment intent if one was captured.
    if (request.deposit_payment_intent_id && request.deposit_status === 'paid') {
      try {
        await stripe.refunds.create({ payment_intent: request.deposit_payment_intent_id });
      } catch (err) {
        console.error('Stripe refund failed:', err.message);
      }
    }

    await supabase
      .from('requests')
      .update({ status: 'refunded', deposit_status: 'refunded', refund_status: 'approved' })
      .eq('id', requestId);

    await supabase
      .from('refund_requests')
      .update({ status: 'approved', reviewed_by: req.user.id })
      .eq('id', refundRequest.id);

    console.log(`Refund approved for request ${requestId} by ${req.user.id}`);
    res.json({ ok: true, status: 'approved' });
  } catch (err) {
    console.error('/api/refund/:requestId/approve error:', err.message);
    res.status(500).json({ error: 'Failed to approve refund' });
  }
});

app.post('/api/refund/:requestId/reject', async (req, res) => {
  try {
    if (!ADMIN_EMAILS.includes((req.user.email || '').toLowerCase())) {
      return res.status(403).json({ error: 'Only admins can review refunds' });
    }
    const { requestId } = req.params;

    const { data: refundRequest } = await supabase
      .from('refund_requests')
      .select('*')
      .eq('request_id', requestId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!refundRequest) return res.status(404).json({ error: 'Refund request not found' });

    await supabase
      .from('refund_requests')
      .update({ status: 'rejected', reviewed_by: req.user.id })
      .eq('id', refundRequest.id);

    await supabase
      .from('requests')
      .update({ refund_status: 'rejected' })
      .eq('id', requestId);

    console.log(`Refund rejected for request ${requestId} by ${req.user.id}`);
    res.json({ ok: true, status: 'rejected' });
  } catch (err) {
    console.error('/api/refund/:requestId/reject error:', err.message);
    res.status(500).json({ error: 'Failed to reject refund' });
  }
});

// ---------------------------------------------------------------------------
// Fallbacks
// ---------------------------------------------------------------------------
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`Handover API listening on ${BACKEND_URL} (port ${PORT})`);
});
