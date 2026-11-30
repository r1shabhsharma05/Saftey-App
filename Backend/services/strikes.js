// 🛡️ Abuse strikes — SafeLife 2.0 Day 23 (plan §6 D23).
//
// A strike is one confirmed abuse event from one actor (an IP — the
// SOS payload carries no stable user identity, so req.ip is the only
// per-device key, the same key the rate limiters use). 3 strikes in
// 24 h blocks that IP's SOS for 1 h; each further strike while
// blocked extends the block 1 h from that strike. A blocked SOS is
// refused loudly (403 + audit line), never silently dropped.
//
// Never throws on bad input: a strike failure must never break the
// SOS or close path it observes.
//
// shortcut: per-instance memory only — same caveat as the limiters'
// memory store. A flood spread across Vercel cold starts partially
// dodges strikes. Cross-instance needs Upstash/DB; upgrade when abuse
// spans cold starts.
const STRIKE_WINDOW_MS = 24 * 60 * 60 * 1000;
const STRIKE_LIMIT = 3;
const BLOCK_MS = 60 * 60 * 1000;

// actor -> [{ reason, at }] (at = epoch ms).
const strikes = new Map();

const validActor = (actor) => typeof actor === "string" && actor.length > 0;

const prune = (actor, nowMs) => {
  const list = strikes.get(actor) || [];
  const kept = list.filter((s) => s.at > nowMs - STRIKE_WINDOW_MS);
  if (kept.length === 0) strikes.delete(actor);
  else strikes.set(actor, kept);
  return kept;
};

const recordStrike = (actor, reason, { nowMs = Date.now() } = {}) => {
  if (!validActor(actor)) return 0;
  const list = prune(actor, nowMs);
  list.push({ reason: typeof reason === "string" ? reason : "abuse", at: nowMs });
  strikes.set(actor, list);
  return list.length;
};

// Daily per-actor caps (N-02/M-06): one SOS may fan out to 10
// contacts, so the SOS ceiling is per USER (JWT id), not per IP —
// an IP bucket is NAT-shared and rotation-prone, and no IP cap
// stops one account fanning out from many IPs. 10 SOS/day/user is
// generous for a real emergency (a panicking user re-presses; a
// battery warning is a separate bucket below) and bounds the
// paid-message spend one account can cause. A cap hit is a rate
// signal, not a strike by itself — but the ROUTE records a strike
// for it (M-04), so repeat cap-hitters escalate into the strike
// block above. Per-instance memory only, like strikes: without a
// shared store a flood spread across cold starts gets 50/day per
// instance — stated here, not hidden.
//
// WHY 50, not 10: the suite encodes 30 SOS/15 min as a legitimate
// burst (simulation.test.js: the 31st SOS in 15 min is refused —
// the first 30 MUST succeed), and a panicking user re-presses SOS.
// A daily cap below that burst would refuse SOS #11 of a burst the
// 15-minute limiter explicitly allows. 50/day/user still bounds a
// runaway client or stolen token to 50 fan-outs a day (each to ≤10
// stored contacts only, N-02) — the 15-minute limiters bound the
// burst, this bounds the day.
const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY_SOS_CAP = 50;
const DAILY_BATTERY_CAP = 10;
const dailyHits = new Map(); // actor -> [epoch ms]

const checkDailyCap = (actor, limit, { nowMs = Date.now(), windowMs = DAY_MS } = {}) => {
  if (!validActor(actor)) return { allowed: true, used: 0 };
  const kept = (dailyHits.get(actor) || []).filter((t) => t > nowMs - windowMs);
  if (kept.length >= limit) {
    dailyHits.set(actor, kept);
    return { allowed: false, used: kept.length };
  }
  kept.push(nowMs);
  dailyHits.set(actor, kept);
  return { allowed: true, used: kept.length };
};

const strikeCount = (actor, { nowMs = Date.now() } = {}) => {
  if (!validActor(actor)) return 0;
  return prune(actor, nowMs).length;
};

const blockedUntilMs = (actor, { nowMs = Date.now() } = {}) => {
  if (!validActor(actor)) return 0;
  const list = prune(actor, nowMs);
  if (list.length < STRIKE_LIMIT) return 0;
  return list[list.length - 1].at + BLOCK_MS;
};

const isBlocked = (actor, { nowMs = Date.now() } = {}) =>
  blockedUntilMs(actor, { nowMs }) > nowMs;

module.exports = {
  STRIKE_WINDOW_MS,
  STRIKE_LIMIT,
  BLOCK_MS,
  DAY_MS,
  DAILY_SOS_CAP,
  DAILY_BATTERY_CAP,
  recordStrike,
  strikeCount,
  isBlocked,
  blockedUntilMs,
  checkDailyCap,
  // Test seam only.
  _reset: () => {
    strikes.clear();
    dailyHits.clear();
  },
};
