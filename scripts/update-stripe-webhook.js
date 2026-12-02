// Adds subscription lifecycle events to the Handover Stripe webhook endpoint.
import 'dotenv/config';
import Stripe from 'stripe';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const WEBHOOK_ID = 'we_1Ui9CJHwNys7Ylqhix1WrP7e';

const endpoint = await stripe.webhookEndpoints.update(WEBHOOK_ID, {
  enabled_events: [
    'checkout.session.completed',
    'account.updated',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'invoice.payment_failed',
  ],
});

console.log('webhook events:', endpoint.enabled_events.join(', '));
