// Serverless proxy for photo food recognition. The Anthropic API key must
// never reach the browser — this is exactly why the old menu/plate-photo
// scanning feature was removed earlier (it called api.anthropic.com
// directly from client code with no auth, which would have meant shipping
// a secret key to every browser). This function holds the key server-side
// and the client only ever talks to our own origin.
//
// Every call here costs real money (an Anthropic API request), so unlike
// the other /api endpoints this one requires the caller to be a signed-in
// user and enforces a monthly scan cap for anyone who isn't Pro. The cap
// is tracked server-side via the service-role client — a free user's own
// auth token can read/update their own profile row per RLS, so the count
// has to be written by code they don't control, or they could just reset
// it themselves with a direct Supabase call.

import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import { withCompGrants } from '../src/lib/compGrants.js';
import { withTrial } from '../src/lib/trial.js';
import { withCoachProAccess } from '../src/lib/proAccess.js';
import { rateLimit, rateLimitByIp, AI_REQUESTS_PER_MINUTE, AI_REQUESTS_PER_IP_PER_MINUTE, tooManyRequests } from './_rateLimit.js';
import { sanitizePhotoExtras } from './_scanExtras.js';
import { handleCors } from './_cors.js';

// Constructed lazily, after the config check below, rather than at module
// load — the SDK throws immediately if ANTHROPIC_API_KEY is missing, which
// at module scope would crash the whole function (every request gets a
// bare 500 with no JSON body) instead of the clean "not fully configured"
// response the config check is supposed to give.
let client;
function getClient() {
  if (!client) client = new Anthropic({ timeout: 45000, maxRetries: 1 });
  return client;
}

const FREE_MONTHLY_SCAN_LIMIT = 5;
const FREE_CORRECTION_GRACE = 10;

const PROMPT = `You're looking at a photo of food. Identify what's in it, break it down into its main components, and estimate each component's nutrition separately.

Reply with ONLY a JSON object (no other text, no markdown code fence) in exactly this shape:
{"name": "short overall dish name", "portion": "estimated total portion, e.g. '1 bowl (~430g total)'", "confidence": "low" | "medium" | "high", "labelVisible": boolean, "insight": "one short sentence", "ingredients": [{"name": "component name, e.g. 'Chicken curry' or 'Rice'", "grams": number, "match": number, "portion": "short portion description", "cal": number, "protein": number, "carbs": number, "fat": number, "fibre": number, "sodium": number, "sugar": number}]}

If the photo doesn't clearly show food, reply with exactly: {"error": "No food detected in this photo."}

Break composite meals into their main visually-distinct components (a curry-and-rice plate is "Chicken curry" + "Rice", not one blob — but don't split further into individual spices, oil, or seasoning). A single simple item (a piece of fruit, a protein bar, a glass of milk) is just one entry in the array. Most photos should produce 1-4 ingredients — don't over-split.

insight: one short sentence (under 25 words) about what stands out nutritionally in this meal, for example that it is high in protein, rich in omega-3 fats, or mostly refined carbs. Describe the food only; don't mention anyone's goals or targets.
match: a whole number from 0 to 100 for how sure you are of what that component is (100 = certain). portion: a short description of that component's portion, for example "6 oz fillet" or "1 cup cooked".

grams is your best estimate of that component's own weight, independent of the others — the user can edit it afterward, so it needs to be a real, standalone weight for that component, not just a share of a total you picked first. Macros are grams, calories are kcal, all rounded to whole numbers except macros can have one decimal. fibre and sugar are grams, sodium is milligrams — same visual-estimate confidence as the main macros, not a separate, more hedged guess. This is a best-effort visual estimate, not a lab measurement — use your best judgement on typical portion sizes and preparation (e.g. oil/butter used in cooking, dressing on a salad).

Portion size is the single biggest source of error in a visual estimate. If the photo shows a real-world reference object at a known typical size — a hand, standard cutlery, a coin, a credit card, a standard dinner plate (~27cm) or bowl — use it to calibrate the scale of the food instead of guessing portion size from the food alone. Say so implicitly through tighter, more confident gram estimates; you don't need to name the reference object in the output.

labelVisible: true only if an actual printed nutrition facts / information panel (with real numbers on it) is legibly visible somewhere in the photo — not just packaging or a brand name. This lets the app offer to re-read the label directly instead of estimating.

Two things that commonly go wrong on packaged/branded products specifically:
- If the photo shows a branded product's packaging with no actual nutrition facts panel visible, you have no real data for calories/carbs/fat — you're guessing from the product category alone. That is at most "medium" confidence, never "high", regardless of how confidently you can name the product.
- Don't let a front-of-pack marketing claim about ONE macro (e.g. "30g protein", "high protein") make you assume the others are low. A real product highlighting its protein content can still carry substantial carbs and fat from its actual base ingredients (whole milk, oats, added sugar, etc.) — estimate those independently from what the product actually is (a milk-based smoothie, a bar, a shake), not from which number the packaging chose to headline.`;

// Correction mode — the user is looking at the same photo and telling us
// what's actually wrong with a first-pass estimate (wrong food, wrong
// portion, etc.), so the prompt carries that estimate plus their comment
// as context instead of asking Claude to start blind. Free-form —
// correcting the food identity and correcting the portion size both flow
// through the same field, since the model can tell which the user means.
function correctionPrompt(previousResult, comment) {
  return `You're looking at a photo of food. A first-pass estimate was made, broken into components, and the user has reviewed it and left a correction.

Previous estimate: ${JSON.stringify(previousResult)}
User's correction: "${comment}"

Re-identify the food and its components, re-estimating nutrition, taking the user's correction as ground truth (e.g. if they say it's actually a different food, a different portion size, or has an extra or missing component, trust that over the photo's first impression).

Reply with ONLY a JSON object (no other text, no markdown code fence) in exactly this shape:
{"name": "short overall dish name", "portion": "estimated total portion, e.g. '1 bowl (~430g total)'", "confidence": "low" | "medium" | "high", "labelVisible": boolean, "insight": "one short sentence", "ingredients": [{"name": "component name", "grams": number, "match": number, "portion": "short portion description", "cal": number, "protein": number, "carbs": number, "fat": number, "fibre": number, "sodium": number, "sugar": number}]}

labelVisible: true only if an actual printed nutrition facts panel (with real numbers) is legibly visible in the photo.

If the correction makes it clear this isn't food at all, reply with exactly: {"error": "No food detected in this photo."}

insight: one short sentence (under 25 words) about what stands out nutritionally in this meal, for example that it is high in protein, rich in omega-3 fats, or mostly refined carbs. Describe the food only; don't mention anyone's goals or targets.
match: a whole number from 0 to 100 for how sure you are of what that component is (100 = certain). portion: a short description of that component's portion, for example "6 oz fillet" or "1 cup cooked".
Macros are grams, calories are kcal, all rounded to whole numbers except macros can have one decimal. fibre and sugar are grams, sodium is milligrams.`;
}

// "Same billing period" is just "same calendar month" — simplest thing
// that resets on its own with no cron job, at the cost of everyone's
// free scans resetting on the 1st rather than on their own signup
// anniversary. Good enough for a 5-scan/month free cap.
function samePeriod(periodStart, today) {
  return !!periodStart && periodStart.slice(0, 7) === today.slice(0, 7);
}

export default async function handler(req, res) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey || !process.env.ANTHROPIC_API_KEY) {
    res.status(500).json({ error: 'Photo recognition is not fully configured' });
    return;
  }
  const supabase = createClient(supabaseUrl, serviceKey);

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
  const userId = userData.user.id;
  if (!(await rateLimit(supabase, `ai:${userId}`, AI_REQUESTS_PER_MINUTE))) {
    tooManyRequests(res);
    return;
  }
  // Also per network address, so making many accounts doesn't multiply the allowance.
  if (!(await rateLimitByIp(req, 'ai', AI_REQUESTS_PER_IP_PER_MINUTE))) {
    tooManyRequests(res);
    return;
  }

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('is_premium, coach_pass, trial_ends_at, photo_scans_used, photo_scans_period_start')
    .eq('id', userId)
    .single();
  if (profileError || !profile) {
    res.status(500).json({ error: "Couldn't verify your account. Try again." });
    return;
  }
  // A comp'd account (compGrants.js), an active free trial (trial.js), and
  // a Coach Pass (proAccess.js — it includes Pro) otherwise only granted
  // Pro in the client's own UI — this endpoint read the real,
  // un-augmented is_premium straight from the DB and still enforced the
  // free-scan cap on them.
  Object.assign(profile, withTrial(profile));
  Object.assign(profile, withCompGrants(profile, userData.user.email));
  Object.assign(profile, withCoachProAccess(profile));

  const { image, mediaType, correction, previousResult } = req.body || {};

  // A correction re-analyzes a scan the user already paid a cap-count
  // for, so it doesn't cost another one — the cap check/increment below
  // is skipped entirely for correction calls, not just the increment.
  // It only counts as one when it carries the estimate it's correcting —
  // a bare `correction` string is just a fresh scan with a note attached.
  const isCorrection = typeof correction === 'string' && correction.trim().length > 0
    && !!previousResult && typeof previousResult === 'object';

  const today = new Date().toISOString().slice(0, 10);
  const inSamePeriod = samePeriod(profile.photo_scans_period_start, today);
  const usedSoFar = inSamePeriod ? profile.photo_scans_used : 0;

  // Corrections can't be tied to a specific earlier scan server-side, so
  // they're free only while the user is under their cap; past it they draw
  // from a small grace allowance (and count) so a direct API caller can't
  // get unlimited scans by labelling every request a correction.
  const scanLimit = FREE_MONTHLY_SCAN_LIMIT + (isCorrection ? FREE_CORRECTION_GRACE : 0);
  if (!profile.is_premium && usedSoFar >= scanLimit) {
    res.status(403).json({
      error: `You've used all ${FREE_MONTHLY_SCAN_LIMIT} free photo scans this month — upgrade to Pro for unlimited scans.`,
      limitReached: true,
    });
    return;
  }

  if (!image) {
    res.status(400).json({ error: 'Missing image' });
    return;
  }
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mediaType)) {
    res.status(400).json({ error: 'Unsupported image type' });
    return;
  }

  try {
    const response = await getClient().messages.create({
      model: 'claude-sonnet-5',
      // Was 512 for a single combined estimate — a per-ingredient array
      // (up to ~4 components, each with its own full macro set) needs more
      // room to avoid truncating mid-JSON on a busier plate.
      max_tokens: 1024,
      // Adaptive thinking is on by default and its budget comes out of
      // max_tokens — on a harder-to-read photo, thinking alone can consume
      // the whole budget and leave zero tokens for the actual answer
      // (content = [thinking], no text block, surfaced as "Couldn't read a
      // response for this photo"). Confirmed against the real API on
      // recognize-menu.js's identical pattern. This is a single-shot
      // structured-JSON extraction with no need for exposed reasoning, so
      // disabling thinking removes the failure mode entirely.
      thinking: { type: 'disabled' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mediaType, data: image } },
            { type: 'text', text: isCorrection ? correctionPrompt(previousResult, correction) : PROMPT },
          ],
        },
      ],
    });

    // Counts against the cap the moment we've actually spent the money on
    // an Anthropic call, regardless of what it returned (a real result, a
    // "no food detected", or an unparseable reply below) — not counted if
    // we rejected the request before ever calling Anthropic (missing
    // image, wrong type, or already over the limit above), or if this is
    // a free correction re-analysis of a scan that already counted.
    if (!profile.is_premium && (!isCorrection || usedSoFar >= FREE_MONTHLY_SCAN_LIMIT)) {
      await supabase.from('profiles')
        .update({ photo_scans_used: usedSoFar + 1, photo_scans_period_start: today })
        .eq('id', userId);
    }

    // Logged on every failure path below — stop_reason and usage are what
    // it takes to diagnose a failure immediately from Vercel's function
    // logs instead of needing a one-off reproduction script against the
    // live API (see recognize-menu.js, which hit exactly this and had to
    // be debugged that way).
    const diagnostics = { stop_reason: response.stop_reason, usage: response.usage };

    const textBlock = response.content.find((b) => b.type === 'text');
    if (!textBlock) {
      console.error('Food recognition returned no text block:', diagnostics);
      res.status(502).json({ error: "Couldn't read a response for this photo. Try again." });
      return;
    }

    let parsed;
    try {
      // Claude was asked for bare JSON, but strip a code fence defensively
      // in case one slips through anyway.
      const cleaned = textBlock.text.trim().replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
      parsed = JSON.parse(cleaned);
    } catch {
      console.error('Failed to parse food recognition response:', { ...diagnostics, text: textBlock.text });
      res.status(502).json({ error: "Couldn't understand the response for this photo. Try again." });
      return;
    }

    if (parsed.error) {
      res.status(200).json({ error: parsed.error });
      return;
    }

    if (!Array.isArray(parsed.ingredients) || parsed.ingredients.length === 0) {
      console.error('Food recognition response missing ingredients array:', { ...diagnostics, text: textBlock.text });
      res.status(502).json({ error: "Couldn't understand the response for this photo. Try again." });
      return;
    }

    res.status(200).json(sanitizePhotoExtras(parsed));
  } catch (err) {
    console.error('Food recognition error:', err);
    res.status(502).json({ error: 'Food recognition is temporarily unavailable.' });
  }
}
