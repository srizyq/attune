// Creates a Stripe Checkout Session for either paid subscription — Coach
// Pass or Pro. The client never talks to Stripe directly for this — the
// secret key and price IDs stay server-only, same reasoning as
// recognize-food.js keeping the Anthropic key off the browser.
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import { coachTrialDays, grantsAccess } from './_stripeState.js';
import { rateLimit, tooManyRequests } from './_rateLimit.js';
import { handleCors, returnOrigin } from './_cors.js';

const PLANS = {
  coach: { priceEnv: 'STRIPE_COACH_PRICE_ID', successParam: 'coach_pass' },
  pro:   { priceEnv: 'STRIPE_PRO_PRICE_ID',   successParam: 'pro' },
};

export default async function handler(req, res) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const plan = PLANS[req.body?.plan] ? req.body.plan : 'coach';
  const { priceEnv, successParam } = PLANS[plan];

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const priceId = process.env[priceEnv];
  if (!supabaseUrl || !serviceKey || !stripeKey || !priceId) {
    res.status(500).json({ error: 'Billing is not fully configured' });
    return;
  }
  const supabase = createClient(supabaseUrl, serviceKey);
  const stripe = new Stripe(stripeKey);

  // app_settings.payments_frozen — a single switch flipped by hand in the
  // Supabase SQL editor (see schema.sql's "Payments freeze switch" block) to
  // stop any new Pro/Coach Pass billing from starting. Checked before the
  // auth lookup below since there's nothing else worth doing once this is
  // on.
  const { data: settings } = await supabase.from('app_settings').select('payments_frozen').maybeSingle();
  if (settings?.payments_frozen) {
    res.status(503).json({ error: 'Payments are paused right now — check back soon.' });
    return;
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) {
    res.status(401).json({ error: 'Sign in required.' });
    return;
  }
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  if (userError || !userData?.user) {
    res.status(401).json({ error: 'Sign in required.' });
    return;
  }
  // A guest (anonymous Supabase user) has no email and no password, so a
  // subscription started here would be tied to a session that can vanish
  // (guest sessions expire, and there's no way to log back into one) —
  // the paying customer would have no way to ever manage or even prove
  // that subscription again. Block it here too, not just in the client
  // buttons, since this endpoint is reachable directly with any valid
  // bearer token.
  if (userData.user.is_anonymous) {
    res.status(403).json({ error: 'Create a full account first — guest sessions can expire, and a subscription needs to stay attached to an account you can always sign back into.' });
    return;
  }
  const userId = userData.user.id;
  if (!(await rateLimit(supabase, `checkout:${userId}`, 5))) {
    tooManyRequests(res);
    return;
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('stripe_customer_id, stripe_subscription_id, coach_pass_status, stripe_pro_subscription_id, pro_status')
    .eq('id', userId)
    .maybeSingle();

  // A second tap, a second tab or a second device would otherwise start a
  // second live subscription and bill twice for the same plan.
  const alreadySubscribed = plan === 'pro'
    ? !!profile?.stripe_pro_subscription_id && grantsAccess(profile?.pro_status)
    : !!profile?.stripe_subscription_id && grantsAccess(profile?.coach_pass_status);
  if (alreadySubscribed) {
    res.status(409).json({ error: "You're already subscribed to this plan. Manage it from Profile, then Manage billing." });
    return;
  }

  const origin = returnOrigin(req);
  const trialDays = coachTrialDays(plan, profile);

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      // Reuse the existing Stripe customer on a resubscribe (or when
      // subscribing to the other plan) rather than creating a duplicate
      // one for the same person.
      customer: profile?.stripe_customer_id || undefined,
      customer_email: profile?.stripe_customer_id ? undefined : (userData.user.email || undefined),
      client_reference_id: userId,
      metadata: { supabase_user_id: userId, plan },
      subscription_data: {
        metadata: { supabase_user_id: userId, plan },
        // Coach Pass only, once per person — see coachTrialDays. The card is
        // collected up front (Checkout's default for subscriptions), so the
        // first charge happens automatically when the trial ends.
        ...(trialDays ? { trial_period_days: trialDays } : {}),
      },
      ...(trialDays ? {
        payment_method_collection: 'always',
        custom_text: { submit: { message: `Your ${trialDays}-day free trial starts today. You won't be charged until it ends, and you can cancel any time before then.` } },
      } : {}),
      success_url: `${origin}/settings?${successParam}=success`,
      cancel_url: `${origin}/settings?${successParam}=cancelled`,
    });
    res.status(200).json({ url: session.url });
  } catch (err) {
    console.error('Stripe checkout session error:', err);
    res.status(500).json({ error: "Couldn't start checkout — try again." });
  }
}
