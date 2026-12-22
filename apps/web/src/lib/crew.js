// Crew identities — every tradesperson gets a name, a face and a one-line personality, dealt fresh each
// game (crewdeal.js) and stable all game. Purely cosmetic; the
// engine never sees these. The FIRST name is drawn from the pool that MATCHES the worker's portrait
// sex (see lib/crewpool.js — label a face female with a …_f / …-f filename; default is male), so a
// woman's face never gets a man's name. Edit the pools freely.
import { crewSex, crewLook, crewPool, faceSex, setLook } from "./crewpool.js";
import { dealCrew } from "./crewdeal.js";

const MALE = [
  "Hank", "Dale", "Earl", "Cletus", "Vern", "Gus", "Floyd", "Roy",
  "Otis", "Bud", "Clyde", "Walt", "Stan", "Merle", "Wade", "Chet",
];
const FEMALE = [
  "Marge", "Ruth", "Opal", "Wanda", "Della", "Hazel", "Pearl", "Edna",
  "Mabel", "Iris", "Lottie", "Verna", "Cora", "Nadine", "Etta", "Fern",
];
const LAST = [
  "Morrow", "Tubbs", "Kowalski", "Hutchins", "Pratt", "Stroud", "Dabney", "Fenwick",
  "Crabb", "Hollis", "Sennett", "Voss", "Buckner", "Pell", "Garrity", "Tillman",
  "Roper", "Mackey", "Dunlap", "Cobb",
];
const FLAVOR = [
  "Never misses a Monday.",
  "Great with customers, slow with paperwork.",
  "Swears the old ways are best.",
  "First in, last out.",
  "Keeps a tidy truck and a tidier ledger.",
  "Has opinions about everyone else's work.",
  "Whistles through the worst jobs.",
  "Cuts corners when the boss isn't looking.",
  "Knows everybody in the Hollow.",
  "Treats every job like it's their own house.",
  "Quick hands, quicker temper.",
  "Always angling for a raise.",
  "Reliable as the sunrise — dull as it, too.",
  "Brings donuts on Fridays.",
  "Reads the manual cover to cover.",
  "Learned the trade from their old man.",
  "Would rather redo it than leave it wrong.",
  "A little slow, but never sloppy.",
  "Talks a big game — mostly backs it up.",
  "Saving up to open their own shop someday.",
];

const hash = (s, salt) => {
  let h = salt >>> 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) >>> 0;
  return h;
};

/** A new game: shuffle the town's tradespeople. getIds → the engine's state.crewIds (join order). */
export function newCrew(seed, getIds) {
  setLook(dealCrew(seed, getIds, { faces: crewPool, male: MALE, female: FEMALE, last: LAST, flavor: FLAVOR }, faceSex));
}

/** Stable {name, flavor} for a worker id (e.g. "T5") — the first name matches the portrait's sex. */
export function crewIdentity(id) {
  const dealt = crewLook(id);
  if (dealt && crewSex(id) === faceSex(dealt.face ?? "")) return { name: dealt.name, flavor: dealt.flavor };
  const s = String(id);
  const first = crewSex(id) === "f" ? FEMALE : MALE;
  return {
    name: `${first[hash(s, 1) % first.length]} ${LAST[hash(s, 7) % LAST.length]}`,
    flavor: FLAVOR[hash(s, 13) % FLAVOR.length],
  };
}
