// Creates a Stripe webhook endpoint for the Handover backend and prints its secret.
import 'dotenv/config';
import Stripe from 'stripe';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const endpoint = await stripe.webhookEndpoints.create({
  url: 'https://handover-api-sfjm.onrender.com/api/stripe/webhook',
  enabled_events: ['checkout.session.completed', 'account.updated'],
  description: 'Handover backend (handover-api on Render)',
});

console.log('webhook endpoint id:', endpoint.id);
console.log('new secret:', endpoint.secret);
console.log('events:', endpoint.enabled_events.join(', '));
