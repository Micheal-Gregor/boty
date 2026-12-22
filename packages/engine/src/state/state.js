// Live game state factories. State is plain serializable data — the engine reads and
// mutates it, the UI renders it. Stage 1 covered the shop & economy; Stage 2 adds jobs and
// invoices. Fields for payables and hands are reserved here so later stages can fill them in
// without reshaping the player object.

import { Deck, makeRng } from "../engine/deck.js";
import { buildGameDeck } from "../engine/deckbuild.js";
import { makeDie } from "../engine/dice.js";

let nextId = 1;
const genId = (prefix) => `${prefix}${nextId++}`;

/** Reset the id counter — used by tests for deterministic ids. */
export function resetIds() {
  nextId = 1;
}

/**
 * Create a fresh tradesperson. In Stage 1 they only cost wages; assignment to jobs
 * arrives in Stage 2.
 */
export function createTradesman() {
  // prod_mod: per-worker productivity from performance reviews (−1 / 0 / +1).
  // flag: grounds to fire WITH cause ("theft" | "poor_review"), or null.
  return { id: genId("T"), assignedJob: null, prod_mod: 0, flag: null };
}

/**
 * Create an equipment instance owned or rented by a player. `defId` references an
 * equipment definition in economy.json.
 */
export function createEquipment(defId, { owned }) {
  return { id: genId("E"), defId, owned, assigned_to: null }; // assigned_to = a tradesman id (model A)
}

/**
 * Instantiate a live job from a job card (template). The deadline is stored as an absolute
 * turn number — the clock "ticks" by the round counter advancing, in every state.
 */
export function createJob(card, currentTurn) {
  return {
    id: genId("J"),
    card: card.id,
    art: card.art ?? null, // per-trade art key for tailored jobs (else null → falls back to card id)
    npc: card.npc ?? null, // word-of-mouth tag (dot/hettrick/lundgren/boon) — drives deck effects
    drawn_turn: currentTurn, // the round this job came in (for Hettrick/Lundgren's same-round check)
    name: card.name,
    value: card.value,
    work_amount: card.work_amount,
    work_done: 0,
    deadline_turn: currentTurn + card.deadline,
    min_tradesmen: card.min_tradesmen,
    max_tradesmen: card.max_tradesmen,
    required_equipment: card.required_equipment ?? null,
    // Payment terms: turns until the invoice collects after completion (longer terms pay more).
    // null → the economy default (invoice_terms).
    terms: card.terms ?? null,
    // To START: your building's tier must be ≥ this (a big job needs a bigger shop).
    required_building_tier: card.required_building_tier ?? 1,
    // To go Active: you must own/rent at least one tool PER assigned tradesperson (gear up
    // the whole crew), on top of any required_equipment type gate.
    equipment_per_tradesman: card.equipment_per_tradesman ?? false,
    droppable: card.droppable,
    // Trade-routed (player-to-player) jobs. A job that needs a trade the drawer lacks routes to
    // the player who HAS that trade (the contractor); hirer_id is the player who drew it and
    // owes the contract value on completion. required_trade is the gating trade.
    required_trade: card.required_trade ?? null,
    hirer_id: null,
    // Subcontract job: you broker it. A rival running `sub_trade` does the work for `sub_cost`;
    // you bill the customer `value` (a markup baked in) and pocket the spread (or factor to break
    // even). When brokered, hirer_id is set to YOU (the GC) and the sub holds the job.
    subcontract: card.subcontract ?? false,
    sub_trade: card.sub_trade ?? null,
    sub_cost: card.sub_cost ?? 0,
    // Civic ("political") jobs: deliver it and the Mayor owes favours (favor_reward to the lead, a
    // cut to the sub); let it collapse and global_penalty grips the whole town.
    political: card.political ?? false,
    favor_reward: card.favor_reward ?? 0,
    global_penalty: card.global_penalty ?? null,
    project_id: card.project_id ?? null, // a phase of a larger phased project (projects.js)
    civic_id: card.civic_id ?? null, // a town-wide civic contract (civics.js) — pays you, PM bonus when all land
    state: "Queued", // Queued | Active | OnHold | Expired | Complete
    assigned_tradesmen: [],
    exposed: false, // set when a STARTED job expires late (matters in later stages)
  };
}

/**
 * A live code-violation / defect on a player's shop. Until fixed it charges `fine` each upkeep
 * and saps `productivity_hit` work from your jobs. Fixing it (fixDefect) clears it now and books
 * the `fix_cost` as a payable due `fix_terms` later — routed to a tradesperson if `fix_trade` is
 * set and someone at the table has it (their AR), else an NPC permit/materials bill.
 */
export function createDefect(card, currentTurn) {
  return {
    id: genId("D"),
    card: card.id,
    name: card.name,
    since_turn: currentTurn,
    fine: card.fine ?? 1,
    fix_cost: card.fix_cost ?? 5,
    fix_trade: card.fix_trade ?? null,
    fix_terms: card.fix_terms ?? 2,
    productivity_hit: card.productivity_hit ?? 1,
  };
}

/** An invoice created when a (non-routed) job completes; collects at due_turn during upkeep. */
export function createInvoice(job, currentTurn, terms) {
  return {
    id: genId("I"),
    amount: job.value,
    source_job: job.id,
    due_turn: currentTurn + terms,
    factored: false,
  };
}

/**
 * A payable (AP) — a bill the player owes. NPC payables go through the escalating Demand Roll
 * when stretched; player payables (owed to another player) open a 4-turn sue window when late.
 */
export function createPayable({ vendor, amount, dueTurn, isNpc, creditorId = null, jobId = null, pending = false }) {
  return {
    id: genId("AP"),
    vendor,
    is_npc: isNpc,
    creditor_id: creditorId, // player id for player-vs-player payables
    job_id: jobId, // the routed job this AP pays for (player payables)
    pending, // a routed-job AP sits pending until the job completes (then it comes due)
    accrued: false, // true once booked to the ledger (Dr expense / Cr AP); drives how it's cleared
    amount,
    due_turn: dueTurn,
    turns_dodged: 0,
    sue_window_remaining: null, // set to economy.sue_window when a player payable goes late
    settled: false,
    collections: false, // true once sold to a collections agency (factored player debt)
    agency_lawyer: false, // collections brings a guaranteed slick lawyer to court
  };
}

/** Create a player in the identical starting state every player shares. */
export function createPlayer(economy, { name, service }) {
  const tradesmen = [];
  for (let i = 0; i < economy.starting_tradesmen; i++) tradesmen.push(createTradesman());

  return {
    id: genId("P"),
    name,
    service,
    cash: economy.starting_cash,
    bankrupt: false,
    aiControlled: false, // a human seat handed to the bot after the player drops/quits (they reclaim on return); distinct from bankrupt — the seat keeps playing

    building: economy.starting_building,
    capacityBonus: 0, // capitalised leasehold improvements add capacity (lost on relocate)
    pendingExpansion: null, // a deferred capital project (readying a move / capacity bump) in flight
    bbbThisTurn: false, // a BBB Special drawn this turn unlocks buying services/improvements
    tradesmen,
    equipment: [],

    // Reserved for later stages (kept empty in Stage 1).
    hand: [],
    jobs: [],
    payables: [],
    invoices: [],
    defects: [], // unfixed code violations — fine + productivity drag until repaired
    modifiers: [], // persistent world cards in play (insurance, marketing, …)
    // The general ledger — every transaction posts here (WORLD.md). Opens with the owner's capital.
    ledger: [
      { turn: 1, memo: "Opening capital", lines: [
        { acct: 1000, amt: economy.starting_cash },
        { acct: 3000, amt: -economy.starting_cash },
      ] },
    ],
  };
}

/**
 * Build the initial game state for a set of players.
 * @param economy loaded economy data
 * @param playerSeeds [{ name, service }]
 * @param options {
 *   fortune?: card[],      // the shared Fortune draw pile (jobs/windfalls/shocks/gifts)
 *   jobprogress?: card[],  // drawn against active jobs in phase 4
 *   civil?: card[],        // Civil deck; hand:true cards feed the gift hand-pile
 *   jobCards?: card[],     // legacy (Stage 1/2 tests): a job-only Fortune deck
 *   seed?: number          // fixes all three shuffles for deterministic tests
 * }
 * Each deck uses its own seeded RNG (seed, seed+1, seed+2) so they shuffle independently and
 * draws from one deck don't perturb another's order. Omitted decks are simply empty.
 */
export function createGame(economy, playerSeeds, options = {}) {
  if (!Array.isArray(playerSeeds) || playerSeeds.length < 1 || playerSeeds.length > 6) {
    throw new Error("Order to Cash supports 1–6 players");
  }
  const seed = options.seed;
  const fortuneCards = options.fortune ?? (options.jobCards ?? []).map((c) => ({ type: "job", ...c }));
  const civilHand = (options.civil ?? []).filter((c) => c.hand);

  // The living deck (Stage: per-player decks): everyone starts with a copy of the same Fortune
  // composition but plays their OWN deck, so mini-game outcomes can inject/remove cards from one
  // player's deck (poach, Hettrick) or all of them (union). Player 0 keeps seed `seed` so existing
  // single-player tests/replays draw identically.
  const players = playerSeeds.map((s) => createPlayer(economy, s));
  // Deal ONE unique deck for this game from the master pool — the same composition for everyone (fair),
  // built once with the game seed. Then each player shuffles their OWN copy, so every seat starts from
  // a unique order. The held-out reserve (+ a fresh spine) refills the rare 2nd pass (Model 2).
  // `scriptedDeck` (the tutorial): a fixed, ordered list dealt in author order, never shuffled, no
  // refill. Otherwise deal the normal unique-per-game shuffled composition.
  const built = options.scriptedDeck
    ? { deck: options.scriptedDeck, reserve: [], spine: [] }
    : buildGameDeck(fortuneCards, undefined, economy.deck_size ?? 60, makeRng(seed === undefined ? undefined : seed + 100));
  // A tier may trade cards in every opening deck: take out whole types, put in named cards. Cutthroat swaps
  // lucky breaks for shared contracts and Favors: more obligations to break, and more ways to punish it.
  const swap = options.scriptedDeck ? null : economy.difficulty_tiers?.[options.difficulty ?? economy.difficulty ?? "standard"]?.deck_swap;
  if (swap) {
    const out = (c) => (swap.out ?? []).includes(c.type);
    built.deck = built.deck.filter((c) => !out(c));
    built.reserve = built.reserve.filter((c) => !out(c));
    for (const [id, n] of Object.entries(swap.in ?? {})) {
      const c = fortuneCards.find((x) => x.id === id);
      if (c) for (let i = 0; i < n; i++) built.deck.push({ ...c });
    }
  }
  const refill = (!options.scriptedDeck && built.reserve.length) ? [...built.reserve, ...built.spine] : null;
  players.forEach((p, i) => {
    p.deck = new Deck(built.deck, makeRng(seed === undefined ? undefined : seed + i), refill, !!options.scriptedDeck);
  });

  // Difficulty (Stage 8): the tier sets the word-of-mouth odds (read live off state.difficulty) and a
  // starting-cash modifier — a touch more runway on Steady, less on Cutthroat. Keep the opening ledger balanced.
  const difficulty = options.difficulty ?? economy.difficulty ?? "standard";
  const cashMod = economy.difficulty_tiers?.[difficulty]?.cash_mod ?? 0;
  if (cashMod) {
    for (const p of players) {
      p.cash += cashMod;
      for (const ln of p.ledger[0].lines) { if (ln.acct === 1000) ln.amt += cashMod; if (ln.acct === 3000) ln.amt -= cashMod; }
    }
  }

  // First-player roll + rotating lead (real games pass rotateFirst). A d6 is re-rolled until it lands
  // on a seated player (1 → seat 0, counting AI seats); then the lead-off rotates one seat clockwise
  // each round so the first-mover edge moves around the table. A dedicated PRNG stream (seed+50) keeps
  // it from disturbing the deck/dice order, so balance and existing tests/replays are untouched.
  const rotate = !!options.rotateFirst;
  let firstSeat = 0, firstRoll = null;
  if (rotate) {
    const n = players.length;
    const rrng = makeRng(seed === undefined ? undefined : seed + 50);
    const rolls = [];
    for (;;) {
      const r = 1 + Math.floor(rrng() * 6);
      rolls.push(r);
      if (r <= n) { firstSeat = r - 1; break; } // landed on a real seat
    }
    firstRoll = { seat: firstSeat, rolls };
  }

  return {
    economy,
    players,
    rotate, // rotate the round lead-off each round (real games); off → seat 0 leads every round (tests)
    firstSeat, // round-1 lead-off (the roll result); round R lead = (firstSeat + R - 1) % n
    firstRoll, // { seat, rolls } — the d6 sequence for the opening "who goes first" reveal (null if !rotate)
    roundPos: 0, // 0-based position within the current round; wraps at n to start the next round
    difficulty, // active tier name — womFires() reads this each trigger
    cardPool: fortuneCards, // the master Fortune composition — the source for living-deck injections
    deckBuild: { size: built.deck.length, reserve: built.reserve.length, pool: fortuneCards.length }, // for the "unique deck dealt" intro
    deckEvents: [], // queued inject/remove descriptors for the UI shuffle reveal (drained each turn)
    discard: [], // the discard pile (stack rules): cards removed in a Cleanup phase — never return to play
    progressDeck: new Deck(options.jobprogress ?? [], makeRng(seed === undefined ? undefined : seed + 1)),
    civilHandDeck: new Deck(civilHand, makeRng(seed === undefined ? undefined : seed + 2)),
    civilEventDeck: new Deck((options.civil ?? []).filter((c) => !c.hand), makeRng(seed === undefined ? undefined : seed + 4)),
    die: makeDie(makeRng(seed === undefined ? undefined : seed + 3)),
    rng: makeRng(seed === undefined ? undefined : seed + 5), // a 0–1 generator for fine probability rolls (e.g. the loan-demand check)
    pendingThreat: null, // active response window, if any
    pendingCourt: [], // NPC court cases awaiting the defendant's lawyer decision
    pendingDamages: [], // botched routed jobs the hirer may sue over (damages → the bank)
    damagesSeq: 0, // per-game counter so each damages claim has a UNIQUE jobId (a job can be sabotaged+caught more than once)
    pendingSettle: [], // natural-6 settlement offers awaiting accept/decline
    estateClaims: [], // a folded shop's lawsuits, handed to the bank/steward: each live party settles 50% or goes to court on their turn
    estateSeq: 0, // per-game counter for estate-claim ids (lockstep-safe)
    reckoningOrder: null, // Final Reckoning: the FIXED trailing-first standings order, captured at year-end (synced so every client steps Last Licks in lockstep)
    reckoningIdx: -1, // which seat in reckoningOrder is taking Last Licks now
    pendingPoach: [], // a rival is luring a worker — counter-offer (+roll) or let them go
    pendingMayor: [], // the Mayor's re-election drive — buy a Favor (10W) or pass
    pendingReferral: [], // a brokered job offered to a contractor — they accept (referrer gets a fee) or refuse
    pendingRouting: [], // a human GC/PM must decide who runs each trade (local subs or the bank/county)
    humanIds: options.humanIds ?? [], // seats driven by a human — they DEFER routing to a modal; AIs decide inline
    plannerIds: options.plannerIds ?? [], // AI seats that decide their own routing (bot-planner styles); other AIs decide inline
    crewIds: players.flatMap((p) => p.tradesmen.map((t) => t.id)), // every worker ever hired, in joining order (the UI deals names/faces by it)
    globalEffects: [], // town-wide conditions (levies/booms) from civic jobs — the global card layer
    projects: [], // phased story-projects in flight (deposit + phases + balance) — projects.js
    civics: [], // town-wide civic contracts in flight (one sub-contract per player + PM) — civics.js
    routed: [], // 3-trade GC contracts in flight (routed.js): bill the client net-90 when all portions land
    routedSeq: 0, // per-game counter for routed-contract ids (lockstep-safe; reset with the state)
    incidents: [], // "light civic" incident contracts in flight (incidents.js): mini-PM fee on all-deliver
    incidentSeq: 0, // per-game counter for incident-contract ids
    civicSeq: 0, projectSeq: 0, globalSeq: 0, // per-state id counters (lockstep-safe; module counters retired)
    turn: 1, // 1-based round counter; game ends after round === max_turns completes
    activePlayerIndex: firstSeat, // round-1 lead-off (0 unless rotateFirst rolled otherwise)
    over: false,
    log: [],
  };
}
