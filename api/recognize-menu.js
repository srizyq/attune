// Serverless proxy for menu-photo recommendations. Same shape as
// api/recognize-food.js (auth required, server-side monthly cap via the
// service-role client, key never reaches the browser) but this one also
// reads the user's goal and today's food_logs itself — "today's remaining
// calories/macros" is the whole point of the recommendation, and computing
// it server-side from data we already have direct access to is more
// trustworthy than taking the client's word for it, at no extra cost.

import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import { withCompGrants } from '../src/lib/compGrants.js';
import { withTrial } from '../src/lib/trial.js';
import { withCoachProAccess } from '../src/lib/proAccess.js';
import { targetsForDate } from '../src/lib/dayTargets.js';
import { detailPrompt, sanitizeDetail } from './_menuDetail.js';
import { sanitizeMenuExtras } from './_scanExtras.js';
import { rateLimit, rateLimitByIp, AI_REQUESTS_PER_MINUTE, AI_REQUESTS_PER_IP_PER_MINUTE, tooManyRequests } from './_rateLimit.js';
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

const FREE_MONTHLY_SCAN_LIMIT = 3;
const FREE_FOLLOW_UP_GRACE = 10;

const GOAL_COPY = {
  lose: 'losing weight (in a calorie deficit)',
  maintain: 'maintaining their current weight',
  build: 'building muscle (in a calorie surplus, prioritising protein)',
};

function buildPrompt(goal, remaining) {
  const goalLine = GOAL_COPY[goal] || 'eating a balanced diet';
  return `You're looking at a photo of a restaurant/fast-food menu. The person ordering is ${goalLine}. Based on what's left in their day, they have roughly:
- ${remaining.calories} kcal
- ${remaining.protein}g protein
- ${remaining.carbs}g carbs
- ${remaining.fat}g fat
remaining today.

Do two things with this menu:

1. Transcribe every individual item on the menu (every dish/side/pizza/salad etc. — skip only non-food entries like a dietary-legend key or a "build your own" instructions blurb with nothing orderable), estimating its nutrition as ordered/described, exactly as listed — no modifications here, that's what part 2 is for. Group items under the section heading they appear under on the menu.

2. Separately, recommend the 3 best options for this person's goal and remaining macros. You're not limited to picking 3 whole standalone items — you can combine items across menu sections (e.g. a main plus a side from elsewhere on the menu) and suggest simple modifications (e.g. dressing on the side, swap fries for a side salad, no bun), as long as it's something they could realistically order at this restaurant. If you suggest a modification, recalculate the macros for the modified version — don't report the stock item's macros for a modified order.

Reply with ONLY a JSON object (no other text, no markdown code fence) in exactly this shape:
{"restaurant": string or null, "advice": string, "items": [{"section": string, "name": string, "description": string, "price": string or null, "cal": number, "protein": number, "carbs": number, "fat": number}, ...], "recommendations": [{"name": string, "items": string, "modifications": string or null, "price": string or null, "match": number, "tip": string or null, "cal": number, "protein": number, "carbs": number, "fat": number, "confidence": "low" | "medium" | "high"}, ...]}

Top-level fields:
- restaurant: the restaurant's name if it is printed on the menu, otherwise the JSON value null
- advice: one or two plain sentences telling this person what to order tonight and why, based on their remaining calories and protein above. Name the dish you rank first.

Field notes for "items" (part 1, every menu item as-is):
- price: the item's price exactly as printed, including its currency symbol if shown (for example $14.50), or the JSON value null if no price is printed
- section: the menu heading this item sits under, for example Pizzas or Small Plates — use the menu's own section names
- name: the item's name exactly as printed
- description: the item's own description/ingredients as printed, or an empty string if it has none
- cal, protein, carbs, fat: your best estimate for one standard serving as printed (for an item with size options like a small/large pizza, estimate the smallest listed size and note that size at the start of description, e.g. "Regular size — ...")

Field notes for "recommendations" (part 2, your 3 picks for this person):
- name: a short label for this pick, for example Grilled chicken bowl, dressing on the side
- items: what it's built from off the menu, for example Grilled chicken bowl plus a side of steamed veggies instead of rice
- modifications: what changed from the stock menu item, as plain text. Use the JSON value null if it was ordered exactly as listed with nothing changed — do not use the word none as a string.
- cal, protein, carbs, fat: numbers only
- confidence: one of low, medium, or high
- match: a whole number from 0 to 100 for how well this pick fits their goal and remaining macros (100 = ideal); the first pick should score highest
- tip: one short practical ordering tip for this pick (for example "Ask for dressing on the side to save ~80 kcal"), or the JSON value null if there isn't a useful one
- price: the price of this pick as printed (the sum if it combines items, with the currency symbol if shown), or the JSON value null if prices aren't printed

Always return exactly 3 recommendations, ranked best first for this person's goal and remaining macros.

If the photo doesn't clearly show a menu, reply with exactly: {"error": "No menu detected in this photo."}

Macros are grams, calories are kcal, all rounded to whole numbers except macros can have one decimal.`;
}

// Correction mode — the user picked an item (from either tab) and is
// telling us what they actually got, so the prompt carries that pick plus
// their comment as context instead of asking Claude to start blind. Same
// photo, no new capture — mirrors recognize-food.js's correction flow.
function correctionPrompt(previousItem, comment) {
  return `You already analyzed a photo of a restaurant/fast-food menu and identified this pick:

${JSON.stringify(previousItem)}

The person has now told you what they actually got or wants changed: "${comment}"

Re-estimate the nutrition for what they actually ordered, using the same menu photo for reference and taking their correction as ground truth (e.g. a different size, an added/removed ingredient, a modification, or a different item entirely).

Reply with ONLY a JSON object (no other text, no markdown code fence) in exactly this shape:
{"name": string, "cal": number, "protein": number, "carbs": number, "fat": number}

If the correction makes it clear this isn't something on this menu at all, reply with exactly: {"error": "Couldn't match that to the menu."}

Macros are grams, calories are kcal, all rounded to whole numbers except macros can have one decimal.`;
}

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
    res.status(500).json({ error: 'Menu recognition is not fully configured' });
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
    .select('is_premium, coach_pass, trial_ends_at, goal, calorie_target, protein_g, carbs_g, fat_g, menu_scans_used, menu_scans_period_start')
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

  const { image, mediaType, correction, previousItem, detail, pick } = req.body || {};

  // A correction re-analyzes an item from a menu already paid a
  // cap-count for, so it doesn't cost another one — the cap check/
  // increment below is skipped entirely for correction calls, same as
  // recognize-food.js's isCorrection branch.
  const isCorrection = typeof correction === 'string' && correction.trim().length > 0
    && !!previousItem && typeof previousItem === 'object';
  // The confirm step's follow-up for a dish that's already been picked
  // (portion sizes, quick tweaks, allergens — see _menuDetail.js). Free for
  // the same reason a correction is: it belongs to a scan already counted.
  const isDetail = !isCorrection && detail === true && !!pick && typeof pick === 'object';
  const isFollowUp = isCorrection || isDetail;

  const today = new Date().toISOString().slice(0, 10);
  const inSamePeriod = samePeriod(profile.menu_scans_period_start, today);
  const usedSoFar = inSamePeriod ? profile.menu_scans_used : 0;

  // Follow-ups can't be tied to a specific earlier scan server-side, so
  // they're free only while under the cap; past it they draw from a small
  // grace allowance (and count) instead of being unlimited.
  const scanLimit = FREE_MONTHLY_SCAN_LIMIT + (isFollowUp ? FREE_FOLLOW_UP_GRACE : 0);
  if (!profile.is_premium && usedSoFar >= scanLimit) {
    res.status(403).json({
      error: `You've used all ${FREE_MONTHLY_SCAN_LIMIT} free menu scans this month — upgrade to Pro for unlimited scans.`,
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

  // "Remaining today" only matters for a fresh scan's recommendations — a
  // correction re-estimates one already-picked item and doesn't touch it,
  // so skip the extra query entirely on that path.
  let remaining = null;
  if (!isFollowUp) {
    // Sum what's already logged today and subtract from target. Clamped
    // at 0 rather than going negative; a person who's already over target
    // still gets sane recommendations instead of a nonsense negative-
    // budget prompt.
    const { data: todayLogs } = await supabase
      .from('food_logs')
      .select('calories, protein_g, carbs_g, fat_g')
      .eq('user_id', userId)
      .eq('logged_date', today);
    const consumed = (todayLogs || []).reduce(
      (acc, row) => ({
        calories: acc.calories + (Number(row.calories) || 0),
        protein: acc.protein + (Number(row.protein_g) || 0),
        carbs: acc.carbs + (Number(row.carbs_g) || 0),
        fat: acc.fat + (Number(row.fat_g) || 0),
      }),
      { calories: 0, protein: 0, carbs: 0, fat: 0 }
    );
    // A rest day can have its own targets. Read separately from the main
    // profile query, which must keep working before that SQL update is run: on
    // an error (missing columns) this just falls back to the everyday targets.
    const { data: dayCols } = await supabase
      .from('profiles')
      .select('rest_day_targets, training_days')
      .eq('id', userId)
      .single();
    // Read on its own so a database that hasn't had the calorie-limit column
    // added yet still gets the rest-day targets above. A Pro member's
    // temporary limit changes what "remaining today" means, so it counts here.
    const { data: limitCols } = await supabase
      .from('profiles')
      .select('calorie_limit_periods')
      .eq('id', userId)
      .single();
    const todays = targetsForDate({ ...profile, ...(dayCols || {}), ...(limitCols || {}) }, today);
    remaining = {
      calories: Math.max(0, Math.round((todays.calories || 2000) - consumed.calories)),
      protein: Math.max(0, Math.round((todays.protein_g || 0) - consumed.protein)),
      carbs: Math.max(0, Math.round((todays.carbs_g || 0) - consumed.carbs)),
      fat: Math.max(0, Math.round((todays.fat_g || 0) - consumed.fat)),
    };
  }

  try {
    const response = await getClient().messages.create({
      model: 'claude-sonnet-5',
      // Transcribing every item on the menu (not just the 3 recommendations)
      // means the reply scales with how many items the menu has — a busy
      // multi-panel menu can run to 30-40 items. 4096 covers that with
      // headroom now that thinking (below) no longer eats into this budget.
      // A correction only re-estimates one item, so it needs far less —
      // still generous, not tightened to the old 512-ish size, since
      // there's no cost benefit to shaving it further.
      max_tokens: isFollowUp ? 1024 : 4096,
      // This model's adaptive thinking is on by default and its budget
      // comes out of max_tokens — on a menu photo dense enough to need real
      // effort to read, thinking alone can consume the entire budget and
      // leave zero tokens for the actual answer (content = [thinking], no
      // text block at all, surfaced as "Couldn't read a response for this
      // menu"). Confirmed by replaying the exact photo that triggered it
      // against the real API. This is a single-shot structured-JSON
      // extraction task with no need for exposed reasoning, so disabling
      // thinking removes the failure mode entirely instead of just making
      // it less likely with a bigger budget.
      thinking: { type: 'disabled' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mediaType, data: image } },
            { type: 'text', text: isDetail ? detailPrompt(pick) : isCorrection ? correctionPrompt(previousItem, correction) : buildPrompt(profile.goal, remaining) },
          ],
        },
      ],
    });

    // Counts against the cap the moment we've actually spent the money on
    // an Anthropic call, not counted if this is a free correction
    // re-analysis of an item from a menu that already counted.
    if (!profile.is_premium && (!isFollowUp || usedSoFar >= FREE_MONTHLY_SCAN_LIMIT)) {
      await supabase.from('profiles')
        .update({ menu_scans_used: usedSoFar + 1, menu_scans_period_start: today })
        .eq('id', userId);
    }

    // Logged on every failure path below so a future incident (a new model
    // version changing behavior again, a genuinely huge menu overflowing
    // even this budget, etc.) shows up in Vercel's function logs with
    // enough to diagnose immediately — stop_reason and usage are exactly
    // what answered "why did this fail?" last time, and without them here
    // that diagnosis meant writing a one-off reproduction script against
    // the live API.
    const diagnostics = { stop_reason: response.stop_reason, usage: response.usage };

    const textBlock = response.content.find((b) => b.type === 'text');
    if (!textBlock) {
      console.error('Menu recognition returned no text block:', diagnostics);
      res.status(502).json({ error: "Couldn't read a response for this menu. Try again." });
      return;
    }

    let parsed;
    try {
      let cleaned = textBlock.text.trim().replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
      // Defensive second layer: if the model still wraps the JSON in stray
      // prose despite being asked not to, take the substring between the
      // first { and the last } rather than failing outright on it.
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start > 0 && end > start) cleaned = cleaned.slice(start, end + 1);
      parsed = JSON.parse(cleaned);
    } catch {
      console.error('Failed to parse menu recognition response:', { ...diagnostics, text: textBlock.text });
      // stop_reason 'max_tokens' here means the JSON was cut off mid-item —
      // a genuinely huge menu overflowing even this budget (transcribing
      // every item scales with how many items there are, unlike the fixed-
      // size food/label prompts). That's a real, different limit from a
      // one-off hiccup, so it gets its own actionable message instead of a
      // generic "try again" that would just fail the same way again.
      res.status(502).json({
        error: response.stop_reason === 'max_tokens'
          ? "This menu has more items than we could read in one go — try scanning one section at a time."
          : "Couldn't understand the response for this menu. Try again.",
      });
      return;
    }

    if (parsed.error) {
      res.status(200).json({ error: parsed.error });
      return;
    }

    res.status(200).json(isDetail ? sanitizeDetail(parsed) : isCorrection ? parsed : sanitizeMenuExtras(parsed));
  } catch (err) {
    console.error('Menu recognition error:', err);
    res.status(502).json({ error: 'Menu recognition is temporarily unavailable.' });
  }
}
