// The planning opponent. Same entry shape as tools/bot.js, but each turn it:
//   1. works out what the next upkeep will cost and keeps that much cash back,
//   2. reinvests in tools, crew and floor space while there are enough rounds left to earn it back,
//   3. matches crew to jobs by what they can actually FINISH before the deadline, and
//   4. winds the shop down at year-end (sells what can't finish, sells spare tools, pays nothing it
//      doesn't have to — "stiffing a vendor and outrunning the clock is a legitimate play").
//
// It reads only what a person at the table can see: its own shop and hand, and rivals' public shops.
// It never looks at a deck, a die or a rival's hand to make a choice. It uses no randomness, so a
// game replays identically.

import { findEquipment, findBuilding } from "../src/engine/economy.js";
import { workerProductivity, isSidelined } from "../src/engine/jobs.js";
import { capacityOf } from "../src/engine/shop.js";
import { recurringExpenses } from "../src/engine/turn.js";
import { hasModifier } from "../src/engine/modifiers.js";

// Tuned over simulated games (see the tournament notes). Turn counts are ROUNDS LEFT, including this one.
export const DEFAULTS = {
  // How this shop deals with the rest of the table (see STYLES).
  regard: "none", // whose gains count against us: none | all | leader | threat | grudge | friend
  seesContracts: true, // weigh group work by what the WHOLE contract is worth to everyone in it
  routing: "math", // who gets the work we hand out: math | locals | bank | denyLeader
  paysLocals: false, // always pay other shops on time
  suits: "math", // math | always | wronged | never
  sabotage: true, rescues: true, wantsFavors: false,
  spite: false, // where sabotage has teeth (Cutthroat): guard the shop, catch culprits, and get even whatever it costs
  reserve: 1.5, // upkeeps of cash to keep back when investing
  reserveBig: 1.5, // the same, before a building move
  hireLeft: 5, buyLeft: 5, rentLeft: 1, shopLeft: 9, warehouseLeft: 12, improveLeft: 8, serviceLeft: 4,
  slackForMove: 1, // start a move when this close to the crew cap
  loanLeft: 99, // take a growth loan only with at least this many rounds left (99 = never)
  urgency: 0, // how much a job about to expire is favoured
  womBonus: 6, dotBonus: 8, penaltyShare: 0.5, civicBonus: 6, ownMoveBonus: 8,
  dodgeNpcFrom: 3, dodgePlayerFrom: 9, stopPayingLeft: 2,
};

const OPEN = new Set(["Queued", "OnHold", "Active"]);
const isOpen = (j) => OPEN.has(j.state);

// Nine ways to run a shop. All plan their crew and jobs the same way; what differs is pace, nerve, and how each
// one treats the other shops.
// `stars` (1-5) is measured, not chosen: wins against an even share at mixed tables of 2-6, all twelve opponents.
// 5 = 1.8x, 4 = 1.4-1.6x, 3 = 0.8-1.3x, 2 = 0.3x, 1 = 0.1x (the original bots). Re-measure after a balance change.
export const STYLES = {
  journeyman: { label: "Journeyman", stars: 2, blurb: "Honest work in a small shop. Never sues, never schemes, and thinks hard before spending.", seesContracts: false, suits: "never", sabotage: false, rescues: false, routing: "locals", paysLocals: true, dodgePlayerFrom: 999, dodgeNpcFrom: 999, reserve: 12, reserveBig: 14, warehouseLeft: 99, improveLeft: 99, serviceLeft: 99 },
  shopkeeper: { label: "Shopkeeper", stars: 4, blurb: "Minds its own shop and sues late payers. Treats group work like any other job.", seesContracts: false, suits: "always", sabotageBlind: true },
  empire: { label: "Empire Builder", stars: 3, blurb: "Borrows early, grows fast, ignores the neighbours.", loanLeft: 18, reserve: 1, reserveBig: 1, warehouseLeft: 9, shopLeft: 7, hireLeft: 4, sabotage: false },
  steady: { label: "Steady Hand", stars: 3, blurb: "Keeps a cushion, never over-builds, honours its contracts.", reserve: 3, reserveBig: 4, warehouseLeft: 99, paysLocals: true, sabotage: false },
  neighbour: { label: "Good Neighbour", stars: 4, blurb: "Gives work to locals, pays on time, rescues partners, only sues when wronged.", regard: "friend", routing: "locals", paysLocals: true, suits: "wronged", sabotage: false },
  grudge: { label: "Grudge Holder", stars: 4, blurb: "A good neighbour until you cross it. Then it gets even, even if that costs it the win.", regard: "grudge", routing: "locals", paysLocals: true, suits: "wronged", spite: true },
  shark: { label: "Shark", stars: 4, blurb: "Everyone's loss is its gain: stalls, sues and sabotages the lot.", regard: "all", routing: "bank", suits: "always", wantsFavors: true },
  giantkiller: { label: "Giant Killer", stars: 3, blurb: "Works with the pack, against whoever is in front.", regard: "leader", routing: "denyLeader", wantsFavors: true },
  dealmaker: { label: "Deal Maker", stars: 5, blurb: "Does the sums each time: helps when helping pays, turns when it doesn't.", regard: "threat" },
};
const tuned = new Map(Object.entries(STYLES).map(([k, v]) => [k, { ...DEFAULTS, ...v }]));
export const styleOf = (name) => tuned.get(name) ?? DEFAULTS;

// ---- Reading the table -----------------------------------------------------------------------
// What a shop is roughly good for, from what's on show: cash, invoices out, bills owed.
const standing = (x) => x.cash + x.invoices.reduce((s, i) => s + i.amount, 0) - x.payables.filter((a) => !a.pending).reduce((s, a) => s + a.amount, 0);

// Who has crossed whom, remembered from the town log everyone can read.
const memory = new WeakMap();
const CROSSED = [
  (l, a, b) => l.startsWith("⚔️") && l.includes(`${a} `) && l.includes(`against ${b}'s `),
  (l, a, b) => l.startsWith("⚖️") && (l.includes(`${a} hauls ${b} before`) || l.includes(`${a} sues ${b} for`)),
  (l, a, b) => l.startsWith("↳") && l.includes(`${a} walked off ${b}'s`),
  (l, a, b) => l.startsWith("⚖️") && l.includes(`${b} may sue ${a} for`),
];
function grudgesOf(state, me) {
  let m = memory.get(state);
  if (!m) memory.set(state, (m = { at: 0, wrongs: {} }));
  for (; m.at < state.log.length; m.at++) {
    const l = String(state.log[m.at] ?? "").trimStart();
    if (!/^(⚔️|⚖️|↳)/.test(l)) continue;
    for (const a of state.players) for (const b of state.players) {
      if (a !== b && CROSSED.some((t) => t(l, a.name, b.name))) { const k = `${a.id}>${b.id}`; m.wrongs[k] = (m.wrongs[k] ?? 0) + 1; }
    }
  }
  return (other) => m.wrongs[`${other.id}>${me.id}`] ?? 0;
}

// The rival who has wronged us most (the better-off one, if it's a tie), or undefined.
function nemesisOf(state, me) {
  const wrongs = grudgesOf(state, me);
  return state.players.filter((o) => o !== me && !o.bankrupt && wrongs(o)).sort((a, b) => wrongs(b) - wrongs(a) || standing(b) - standing(a))[0];
}

// The tier's own sabotage rules, if it has them (Cutthroat), and what getting caught can be expected to cost.
const roughRules = (state) => state.economy.difficulty_tiers?.[state.difficulty]?.sabotage ?? null;
const riskOfSabotage = (state, victim) => {
  if (!roughRules(state)) return 1; // ordinary tiers: a small flat risk
  const eco = state.economy, caught = (eco.cards.sabotage_caught + (hasModifier(victim, "private_security") ? eco.security.catch_bonus : 0)) / 6;
  return caught * (0.6 * (roughRules(state)?.damages ?? eco.cards.sabotage_damages) + eco.civil.legal_fee);
};

// How much a W in each rival's pocket hurts us. 1 = as much as losing a W ourselves; below 0 = we're glad of it.
function regardFor(state, me, P) {
  const rivals = state.players.filter((x) => x !== me && !x.bankrupt);
  const w = new Map(rivals.map((r) => [r.id, 0]));
  if (P.regard === "all") for (const r of rivals) w.set(r.id, 1);
  if (P.regard === "friend") for (const r of rivals) w.set(r.id, -0.15);
  if (P.regard === "leader") {
    const top = [...rivals].sort((a, b) => standing(b) - standing(a))[0];
    if (top) w.set(top.id, standing(top) > standing(me) ? 1.2 : 0.4);
  }
  if (P.regard === "grudge" && P.spite && roughRules(state)) { // one nemesis; the rest are merely on notice
    const foe = nemesisOf(state, me), wrongs = grudgesOf(state, me);
    for (const r of rivals) w.set(r.id, r === foe ? Math.min(2, 0.75 * wrongs(r)) : wrongs(r) ? 0.3 : -0.1);
  } else if (P.regard === "grudge") { const wrongs = grudgesOf(state, me); for (const r of rivals) w.set(r.id, wrongs(r) ? Math.min(1.5, 0.75 * wrongs(r)) : -0.1); }
  if (P.regard === "threat" && rivals.length) {
    // The chance each rival is the one we end up having to beat.
    const top = Math.max(...rivals.map(standing));
    const e = rivals.map((r) => Math.exp((standing(r) - top) / 25)), sum = e.reduce((a, b) => a + b, 0);
    rivals.forEach((r, i) => w.set(r.id, e[i] / sum));
  }
  return (id) => w.get(id) ?? 0;
}

// The chance somebody else's share of a contract gets delivered, judged from their shop floor.
function deliveryOdds(state, owner, job) {
  if (!job) return 0;
  const rounds = (job.project_id ? 99 : job.deadline_turn - state.turn) + 1, need = job.work_amount - job.work_done;
  const burn = job.assigned_tradesmen.reduce((s, id) => s + workerProductivity(state.economy, owner, id), 0);
  if (burn > 0) return Math.ceil(need / burn) <= rounds ? 0.88 : 0.25;
  const best = Math.max(0, ...owner.tradesmen.map((t) => workerProductivity(state.economy, owner, t.id))) * Math.min(job.max_tradesmen, owner.tradesmen.length);
  return best > 0 && Math.ceil(need / best) < rounds ? 0.6 : 0.15;
}
const find = (state, jobId) => { for (const o of state.players) { const j = o.jobs.find((x) => x.id === jobId); if (j) return { owner: o, job: j }; } return {}; };
const restOdds = (state, portions, mineId) => portions.reduce((q, x) => {
  if (x.done || x.bank || x.job_id === mineId) return q;
  const { owner, job } = find(state, x.job_id);
  return q * (owner ? deliveryOdds(state, owner, job) : 0);
}, 1);

// What changes hands if `job` (held by `holder`) is delivered rather than dropped: { playerId: W }.
// This is the whole contract's money, not just the line on the job card.
export function stakes(state, holder, job) {
  const eco = state.economy, d = {};
  const add = (id, v) => { if (id) d[id] = (d[id] ?? 0) + v; };
  const suit = (from, to, v) => { add(from, 0.5 * v + 1); add(to, -(0.5 * v - 1)); }; // a no-show gets sued at even odds
  const rt = job.routed_id && (state.routed ?? []).find((c) => c.id === job.routed_id);
  const inc = job.incident_id && (state.incidents ?? []).find((c) => c.id === job.incident_id);
  const cv = job.civic_id && (state.civics ?? []).find((c) => c.id === job.civic_id);
  const pj = job.project_id && (state.projects ?? []).find((c) => c.id === job.project_id);
  if (job.hirer_id) { // paid by another shop
    const pay = job.subcontract ? job.sub_cost : job.value;
    add(holder.id, pay * 0.85); add(job.hirer_id, -pay * 0.85); suit(holder.id, job.hirer_id, pay);
    if (job.subcontract) add(job.hirer_id, job.value);
  } else add(holder.id, job.value);
  if (rt) add(rt.gc_id, rt.client_value * restOdds(state, rt.portions, job.id));
  if (inc) { add(inc.pm_id, inc.fee * restOdds(state, inc.portions, job.id)); if (inc.pm_id !== holder.id) suit(holder.id, inc.pm_id, job.value); }
  if (cv) {
    const q = restOdds(state, cv.contracts, job.id);
    add(cv.pm_id, q * (0.2 * cv.contracts.reduce((s, c) => s + c.value, 0) + 5 * cv.favor_reward));
    if (cv.pm_id !== holder.id) suit(holder.id, cv.pm_id, job.value);
    const bite = cv.global_penalty?.kind === "levy" ? cv.global_penalty.magnitude * cv.global_penalty.turns : 2;
    for (const x of state.players) if (!x.bankrupt) add(x.id, q * Math.min(bite, eco.max_turns - state.turn));
  }
  if (pj) add(pj.leadId, pj.balance * restOdds(state, pj.phases.map((x) => ({ ...x, job_id: x.jobId })), job.id));
  if (job.readying_for) { suit(holder.id, job.readying_for, job.value); add(job.readying_for, 3); }
  else if (job.readying) add(holder.id, 5);
  return d;
}
const tally = (d, me, regard) => Object.entries(d).reduce((s, [id, v]) => s + (id === me.id ? v : -regard(id) * v), 0);

// ---- Answering the table's questions (offers, suits, who gets the work) ------------------------
export function plannerResolve(game, opts = {}, P = DEFAULTS) {
  const state = game.state, eco = state.economy, p = game.currentPlayer;
  const humanIds = opts.humanIds ?? new Set(), regard = regardFor(state, p, P);
  const left = eco.max_turns - state.turn + 1;
  const byId = (id) => state.players.find((x) => x.id === id);
  game.autoResolveEstate();
  while (game.routingCases[0]?.actorId === p.id) {
    const plan = game.routingCases[0], choices = {};
    const lead = state.players.filter((x) => !x.bankrupt).sort((a, b) => standing(b) - standing(a))[0];
    for (const x of plan.portions.filter((y) => y.choosable)) {
      const pay = plan.kind === "routed" ? plan.subVal : plan.value;
      // bank: certain, but we bill nothing for it. local: we keep the markup, they get paid, and they may not show.
      const risk = 0.12 * (plan.kind === "routed" ? plan.markup * plan.portions.length + pay : plan.fee); // they don't show about 1 time in 8
      const ours = risk - (plan.kind === "routed" ? plan.markup : 0);
      const mathSaysBank = ours + regard(x.subId) * pay > 0;
      if (P.routing === "bank" || (P.routing === "math" && mathSaysBank) || (P.routing === "denyLeader" && lead?.id === x.subId && lead !== p) || (P.regard === "grudge" && regard(x.subId) > 0)) choices[x.trade] = "bank";
    }
    game.decideRouting(choices);
  }
  game.autoResolveSettle();
  game.autoResolveCourt();
  for (const c of [...game.damagesCases]) {
    const them = byId(c.contractorId);
    if (c.settlement != null) { game.respondSettlement(c.jobId, true); continue; }
    if (!them || them.bankrupt || humanIds.has(them.id) && !opts.allowSueHumans || p.cash <= 3 || P.suits === "never") continue;
    const v = Math.min(c.value, Math.max(0, them.cash));
    if (0.5 * v - 1 + regard(them.id) * (0.5 * v + 1) <= 0) continue;
    // Caught a saboteur, and there is real money in it: bring the lawyer.
    game.sueDamages(c.jobId, { slick: !!c.sabotage && c.value >= 8 && p.hand.some((x) => x.type === "slick_lawyer") });
    if (humanIds.has(them.id)) return;
    const lawyer = them.hand.some((x) => x.type === "slick_lawyer");
    game.respondToThreat({ contest: c.value > 2 && them.cash > 1, ownLawyer: lawyer });
  }
  while (state.pendingPoach.length) game.resolvePoach(state.pendingPoach[0].workerId, { counter: left <= 3 || p.cash < 5 ? 0 : 2 });
  while (state.pendingMayor.length) game.resolveMayor({ buy: P.spite && roughRules(state) && left >= 3 && nemesisOf(state, p) ? p.cash >= 25 : P.wantsFavors ? p.cash >= 25 && left >= 5 : p.cash >= 60 && left >= 10 });
  for (const r of state.pendingReferral.filter((x) => x.contractor_id === p.id)) {
    const busy = p.jobs.filter((j) => OPEN.has(j.state)).length;
    game.resolveReferral(r.id, { accept: p.tradesmen.length > busy && left > 2 && r.job.value - r.fee - regard(r.referrer_id) * r.fee > 0 });
  }
}

export function plannerActions(game, opts = {}, tuning = DEFAULTS) {
  const state = game.state, eco = state.economy, p = game.currentPlayer, P = tuning;
  const regard = regardFor(state, p, P);
  const humanIds = opts.humanIds ?? new Set();
  const allowSueHumans = !!opts.allowSueHumans;
  const left = eco.max_turns - state.turn + 1; // work phases left, counting this one
  const act = (fn) => { try { fn(); return true; } catch { return false; } };
  const holds = (pl, type) => pl.hand.some((c) => c.type === type);
  const tier = () => findBuilding(eco, p.building).tier ?? 1;
  const upkeep = () => recurringExpenses(state, p).total;
  const owns = (id) => id == null || p.equipment.some((e) => e.defId === id);

  // Cash the next upkeep could demand, less the invoices that land just before it.
  const nextBill = () => {
    const due = p.payables.filter((a) => !a.pending && a.is_npc && a.due_turn <= state.turn + 1).reduce((s, a) => s + a.amount + 1, 0);
    const move = p.pendingExpansion ? p.pendingExpansion.balance : 0;
    return upkeep() + due * 0.5 + move;
  };
  const landing = () => p.invoices.filter((i) => i.due_turn <= state.turn + 1).reduce((s, i) => s + i.amount, 0);
  const canSpend = (cost, turns = P.reserve) =>
    p.cash >= cost && p.cash - cost + landing() >= nextBill() + upkeep() * (Math.min(turns, left) - 1);

  // --- 1. Obligations -------------------------------------------------------------------------
  if (holds(p, "favor") && p.defects.length && left > 1) {
    const worst = [...p.defects].sort((a, b) => b.fix_cost - a.fix_cost)[0];
    act(() => game.playFavor(p.id, worst.id));
  }
  if (left > 1) for (const d of [...p.defects]) act(() => game.fixDefect(d.id));
  if (left > P.stopPayingLeft) {
    for (const a of [...p.payables]) {
      if (a.pending || state.turn < a.due_turn) continue;
      // Stiffing another shop: they'll likely sue, and lose a third of the time.
      const stall = a.is_npc ? 0 : a.amount / 3 - 3 + regard(a.creditor_id) * (a.amount / 3 - 1);
      const floor = a.is_npc ? P.dodgeNpcFrom : P.paysLocals && regard(a.creditor_id) <= 0 ? 999 : P.seesContracts ? (stall > 0 ? 0 : 999) : P.dodgePlayerFrom;
      if (a.amount < floor && p.cash - a.amount >= nextBill() - landing()) act(() => game.payPayable(a.id));
    }
  }

  // A suit hanging over us: settle for half before it's heard, if they haven't moved yet.
  for (const c of [...game.suitsAgainstMe]) if (P.seesContracts && c.settlement == null && c.value >= 4 && p.cash > c.value) act(() => game.offerSettlement(c.jobId));

  // --- 2. Reinvest ----------------------------------------------------------------------------
  if (left >= P.loanLeft && p.cash < upkeep() * 4 && !recurringExpenses(state, p).interest) act(() => game.drawCredit());

  const crew = () => p.tradesmen.length;
  const bareHands = () => p.tradesmen.filter((t) => !p.equipment.some((e) => e.assigned_to === t.id)).length;
  const pro = eco.equipment.reduce((a, b) => (b.speed > a.speed ? b : a));
  const wantTool = () => {
    if (p.acquiredEquipThisTurn) return;
    if (bareHands()) {
      if (left >= P.buyLeft && canSpend(pro.buy_cost)) return void act(() => game.buyEquipment(pro.id));
      if (left <= 2 || (left >= P.rentLeft && canSpend(pro.rent_per_turn))) return void act(() => game.rentEquipment(pro.id));
    }
    // A queued job gated on a tool we don't own, that the crew could still finish.
    const gated = p.jobs.filter((j) => isOpen(j) && !owns(j.required_equipment) && j.required_building_tier <= tier())
      .sort((a, b) => b.value - a.value)[0];
    if (gated) {
      const def = findEquipment(eco, gated.required_equipment);
      const rounds = Math.min(gated.deadline_turn - state.turn + 1, left);
      if (rounds * pro.speed * Math.max(1, Math.min(crew(), gated.max_tradesmen)) < gated.work_amount) return;
      if (left >= P.buyLeft && canSpend(def.buy_cost)) act(() => game.buyEquipment(def.id));
      else if (canSpend(def.rent_per_turn)) act(() => game.rentEquipment(def.id));
    }
  };
  const wantHire = () => {
    if (left >= P.hireLeft && !p.hiredThisTurn && crew() < capacityOf(eco, p) && canSpend(eco.sign_on_fee + eco.wage_per_turn)) act(() => game.hire());
  };
  const wantRoom = () => {
    if (p.pendingExpansion || crew() < capacityOf(eco, p) - P.slackForMove) return;
    const next = eco.buildings.find((b) => b.tier === tier() + 1);
    if (next) {
      const spec = eco.expansion[next.id];
      const needed = next.tier === 2 ? P.shopLeft : P.warehouseLeft;
      if (left >= needed && canSpend(spec.fee + eco.expansion.insurance, P.reserveBig)) return void act(() => game.startExpansion(next.id));
    }
    if (p.bbbThisTurn && left >= P.improveLeft && canSpend(eco.expansion.improve.fee + eco.expansion.insurance, P.reserveBig)) act(() => game.startExpansion("improve"));
  };
  wantTool(); wantHire(); wantTool(); wantRoom();
  if (p.bbbThisTurn && left >= P.serviceLeft) {
    for (const [kind, ok] of [["private_security", P.spite && !!roughRules(state) && !!nemesisOf(state, p)], ["marketing", crew() >= 1], ["training", crew() >= 2]]) {
      if (ok && !hasModifier(p, kind) && canSpend(2)) act(() => game.buyService(kind));
    }
  }

  // --- 3. Match crew to jobs ------------------------------------------------------------------
  const roundsFor = (j) => Math.min(j.project_id || j.readying ? 99 : j.deadline_turn - state.turn + 1, left);
  const speed = (t) => workerProductivity(eco, p, t.id);
  const geared = (t) => p.equipment.some((e) => e.assigned_to === t.id);
  const startable = (j) => isOpen(j) && owns(j.required_equipment) && j.required_building_tier <= tier();
  const worth = (j) => {
    if (P.seesContracts && (j.hirer_id || j.routed_id || j.incident_id || j.civic_id || j.project_id || j.readying)) return tally(stakes(state, p, j), p, regard);
    let v = j.value * (j.hirer_id && !j.subcontract ? 0.9 : 1);
    if (j.subcontract && j.hirer_id) v = j.sub_cost;
    if (j.hirer_id || j.readying_for || j.routed_id || j.incident_id || j.project_id) v += j.value * P.penaltyShare; // a botch gets us sued
    if (j.readying && !j.readying_for) v += P.ownMoveBonus;
    if (j.civic_id || j.political) v += P.civicBonus;
    if (left > 6 && j.npc === "dot") v += P.dotBonus;
    if (left > 6 && (j.npc === "hettrick" || j.npc === "lundgren") && j.drawn_turn === state.turn) v += P.womBonus;
    return v;
  };
  // Chance a job lands, given the crew's work per round. Each round flips one progress card:
  // 1 in 20 sinks the job, 1 in 20 finishes it, the rest wobble around zero.
  const outlook = (j, burn) => {
    const need = j.work_amount - j.work_done, have = roundsFor(j);
    if (burn <= 0 || have <= 0) return { rounds: 99, odds: 0 };
    const rounds = Math.max(1, Math.ceil(need / burn));
    const odds = rounds <= have ? 0.95 ** rounds : need - burn * have <= 2 ? 0.25 : 0.05;
    return { rounds: Math.min(rounds, have), odds, slack: have - rounds };
  };
  const planCrew = () => {
    const free = p.tradesmen.filter((t) => !isSidelined(t, state.turn)).sort((a, b) => speed(b) - speed(a));
    const plan = new Map();
    const pool = p.jobs.filter(startable);
    while (free.length) {
      let best = null;
      for (const j of pool) {
        if (plan.has(j.id)) continue;
        const hands = j.equipment_per_tradesman ? free.filter(geared) : free;
        for (let n = Math.max(1, j.min_tradesmen); n <= Math.min(hands.length, j.max_tradesmen); n++) {
          const team = hands.slice(0, n);
          const o = outlook(j, team.reduce((s, t) => s + speed(t), 0));
          if (!o.odds) continue;
          const score = (worth(j) * o.odds) / (n * o.rounds) * (1 + (o.slack >= 0 ? P.urgency / (1 + o.slack) : 0));
          if (P.seesContracts && score <= 0) continue; // delivering this would hurt us more than dropping it
          if (!best || score > best.score) best = { j, team, score };
        }
      }
      if (!best) break;
      plan.set(best.j.id, best.team);
      for (const t of best.team) free.splice(free.indexOf(t), 1);
    }
    // Spare hands double up wherever there's still room.
    for (const t of [...free]) {
      const j = pool.filter((x) => plan.has(x.id) && plan.get(x.id).length < x.max_tradesmen && (!x.equipment_per_tradesman || geared(t))).sort((a, b) => worth(b) - worth(a))[0];
      if (j) plan.get(j.id).push(t);
    }
    return plan;
  };
  const plan = planCrew();
  const same = (j) => { const want = plan.get(j.id) ?? []; return want.length === j.assigned_tradesmen.length && want.every((t) => j.assigned_tradesmen.includes(t.id)); };
  const changed = p.jobs.filter((j) => isOpen(j) && !same(j));
  for (const j of changed) if (j.assigned_tradesmen.length) act(() => game.holdJob(j.id));
  for (const j of changed) for (const t of plan.get(j.id) ?? []) act(() => game.assignJob(j.id, t.id));

  // --- 4. Cards -------------------------------------------------------------------------------
  const burnOf = (j) => j.assigned_tradesmen.reduce((s, id) => s + workerProductivity(eco, p, id), 0);
  const running = () => p.jobs.filter((j) => isOpen(j) && j.assigned_tradesmen.length);
  const spare = P.spite && roughRules(state) && left > 3 ? 1 : 0; // keep one Rush back to stop a saboteur
  while (p.hand.filter((c) => c.type === "rush").length > spare) {
    const gain = (j) => {
      const b = burnOf(j), now = outlook(j, b), rushed = outlook({ ...j, work_done: j.work_done + eco.cards.rush_work }, b);
      return worth(j) * (rushed.odds - now.odds) + (now.rounds - rushed.rounds) * j.assigned_tradesmen.length * 2;
    };
    const j = running().sort((a, b) => gain(b) - gain(a))[0];
    if (!j || gain(j) < (left > 3 ? 4 : 0.5) || !act(() => game.playRush(j.id))) break;
  }
  if (holds(p, "buy_time")) {
    const late = running().filter((j) => { const o = outlook(j, burnOf(j)); return o.odds < 0.5 && roundsFor(j) < left; }).sort((a, b) => b.value - a.value)[0];
    if (late) act(() => game.playBuyTime(late.id));
    else if (P.rescues && P.seesContracts) { // a partner is about to miss the deadline on a contract we stand to be paid for
      const partner = state.players.filter((o) => o !== p && !o.bankrupt).flatMap((o) => o.jobs.filter((j) => isOpen(j) && (j.routed_id || j.incident_id || j.civic_id) && j.deadline_turn - state.turn <= 1 && deliveryOdds(state, o, j) < 0.5).map((j) => ({ j, gain: tally(stakes(state, o, j), p, regard) })))
        .filter((x) => x.gain > 6).sort((a, b) => b.gain - a.gain)[0];
      if (partner) act(() => game.playBuyTime(partner.j.id));
    }
  }

  // --- 5. Tidy the queue ----------------------------------------------------------------------
  for (const j of [...p.jobs]) {
    if (j.hirer_id || !j.droppable || !isOpen(j) || j.readying || j.project_id || j.civic_id || j.routed_id || j.incident_id) continue;
    const lastChance = roundsFor(j) <= 1;
    const staffed = j.assigned_tradesmen.length > 0;
    const hopeless = staffed && outlook(j, burnOf(j)).odds * j.value < Math.max(1, Math.floor(j.value * eco.sell_rate));
    if (lastChance && (!staffed || hopeless)) act(() => game.sellJob(j.id));
  }

  // --- 6. Stay solvent ------------------------------------------------------------------------
  const short = () => p.cash + landing() < nextBill();
  while (left > 1 && short()) {
    const inv = p.invoices.filter((i) => i.due_turn > state.turn + 1).sort((a, b) => a.amount - b.amount)[0];
    if (!inv || !act(() => game.factorInvoice(inv.id))) break;
  }
  if (left > 1 && short()) act(() => game.drawCredit());

  // --- 7. Rivals ------------------------------------------------------------------------------
  const byId = (id) => state.players.find((x) => x.id === id);
  const settle = () => { // a bot target answers on the spot, exactly as in bot.js
    const t = state.pendingThreat;
    if (!t) return;
    if (t.type === "sabotage") return void act(() => game.respondToThreat({ counter: holds(byId(t.ownerId), "rush") }));
    const d = byId(t.debtorId ?? t.contractorId);
    act(() => game.respondToThreat({ contest: d.cash >= eco.civil.legal_fee, ownLawyer: holds(d, "slick_lawyer") }));
  };
  if (holds(p, "favor") && !state.pendingThreat && P.sabotage) {
    let pick = null;
    if (!P.seesContracts) { // the plain version: the richest rival's best job, late in the year
      const mark = left <= 8 && state.players.filter((x) => x !== p && !x.bankrupt).sort((a, b) => b.cash - a.cash)[0];
      const job = mark && mark.jobs.filter((j) => isOpen(j) && j.assigned_tradesmen.length && j.hirer_id !== p.id && j.readying_for !== p.id).sort((a, b) => b.value - a.value)[0];
      if (job) pick = { o: mark, j: job };
    } else { // pulling a deadline in only matters if it makes them MISS it — and one missed share can sink a whole contract
      for (const o of state.players) {
        if (o === p || o.bankrupt) continue;
        for (const j of o.jobs) {
          if (!isOpen(j) || j.project_id || j.readying) continue;
          const kill = deliveryOdds(state, o, j) - deliveryOdds(state, o, { ...j, deadline_turn: j.deadline_turn - eco.cards.sabotage_delay });
          const gain = -tally(stakes(state, o, j), p, regard) * kill * 0.85 - riskOfSabotage(state, o);
          if (gain > (left > 4 ? 5 : 0.5) && (!pick || gain > pick.gain)) pick = { o, j, gain };
        }
      }
    }
    const foe = P.spite && roughRules(state) ? nemesisOf(state, p) : null;
    if (foe) { // getting even: save the Favor for our nemesis and use it where it hurts THEM most, never mind our own books
      if (left > 2) pick = null;
      const hurt = foe.jobs.filter((j) => isOpen(j) && !j.project_id && !j.readying).map((j) => ({ o: foe, j,
        gain: (stakes(state, foe, j)[foe.id] ?? 0) * (deliveryOdds(state, foe, j) - deliveryOdds(state, foe, { ...j, deadline_turn: j.deadline_turn - eco.cards.sabotage_delay })) }))
        .sort((x, y) => y.gain - x.gain)[0];
      if (hurt && hurt.gain > (left > 4 ? 2 : 0)) pick = hurt;
    }
    if (pick && act(() => game.favorSabotage(pick.j.id)) && (!humanIds.has(pick.o.id) || !allowSueHumans)) settle();
  }
  for (const o of state.players) {
    if (o === p || o.bankrupt || (humanIds.has(o.id) && !allowSueHumans) || state.pendingThreat) continue;
    const debt = o.payables.find((a) => a.creditor_id === p.id && !a.is_npc && !a.pending && a.sue_window_remaining > 0 && state.turn >= a.due_turn && (a.turns_dodged ?? 0) >= 1);
    const take = debt ? Math.min(debt.amount, o.cash) : 0;
    const pays = P.suits === "always" || (P.suits === "math" ? 0.67 * (take + 3) - 1 + regard(o.id) * (0.67 * (take + 3) + 1) > 0 : P.suits === "wronged" && ((debt?.turns_dodged ?? 0) >= 2 || (P.spite && roughRules(state) && regard(o.id) > 0.5)));
    if (debt && o.cash > 2 && pays && act(() => game.sue(o.id, debt.id))) { if (!humanIds.has(o.id) || !allowSueHumans) settle(); break; }
  }

  // --- 8. The last round: nothing in the shop is worth anything at the gala but cash -------------
  if (left === 1) {
    const busy = new Set(running().flatMap((j) => j.assigned_tradesmen));
    const gates = new Set(running().map((j) => j.required_equipment).filter(Boolean));
    for (const e of [...p.equipment]) {
      if (!e.owned || busy.has(e.assigned_to)) continue;
      if (gates.has(e.defId) && p.equipment.filter((x) => x.defId === e.defId).length === 1) continue;
      act(() => game.disposeEquipment(e.id));
    }
  }
}
