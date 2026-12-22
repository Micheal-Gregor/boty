// Deals crew looks like a shuffled deck: a fresh order every game, and no repeats until the deck runs out.
// Pure (no Vite, no DOM). The deal depends only on the game's seed and the order workers joined the game
// (state.crewIds), so every online client — and anyone reconnecting — sees the same person.

function makeRng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function endlessDeck(cards, rng) {
  let pile = [];
  return () => {
    if (!pile.length) {
      pile = [...cards];
      for (let i = pile.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [pile[i], pile[j]] = [pile[j], pile[i]]; }
    }
    return pile.pop();
  };
}

/** pools: { faces, male, female, last, flavor }; sexOf(face) → "m" | "f". Returns look(id) → { face, name, flavor } or null. */
export function dealCrew(seed, getIds, pools, sexOf) {
  const salt = (n) => makeRng((seed ^ Math.imul(n, 0x9e3779b1)) >>> 0);
  const face = endlessDeck(pools.faces, salt(1)), last = endlessDeck(pools.last, salt(4)), flavor = endlessDeck(pools.flavor, salt(5));
  const first = { m: endlessDeck(pools.male, salt(2)), f: endlessDeck(pools.female, salt(3)) };
  const dealt = new Map();
  let at = 0;
  return (id) => {
    const ids = getIds() ?? [];
    for (; at < ids.length; at++) {
      const f = face();
      dealt.set(ids[at], { face: f, name: `${first[f ? sexOf(f) : "m"]()} ${last()}`, flavor: flavor() });
    }
    return dealt.get(id) ?? null;
  };
}
