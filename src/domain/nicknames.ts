// Nickname equivalence groups used for identity matching.
// A name can sit in several groups (e.g. "alex"); two first names match when
// they are equal or share at least one group. Deliberately small and explicit:
// a missing variant produces a duplicate (safe), never a wrong merge.
const GROUPS: string[][] = [
  ["margaret", "peggy", "maggie", "meg", "marge", "margie"],
  ["raymond", "ray"],
  ["alejandro", "alex", "alejo"],
  ["alexander", "alex", "al", "xander"],
  ["alexandra", "alex", "lexi", "sandra"],
  ["robert", "bob", "bobby", "rob", "robbie", "bert"],
  ["william", "bill", "billy", "will", "willy", "liam"],
  ["katherine", "kate", "katie", "kathy", "kat", "catherine", "cathy"],
  ["elizabeth", "liz", "beth", "betty", "eliza", "lizzie"],
  ["jonathan", "jon", "johnny"],
  ["john", "jon", "johnny", "jack"],
  ["michael", "mike", "mikey", "mick"],
  ["patricia", "pat", "patty", "trish"],
  ["francisco", "frank", "paco", "pancho"],
  ["guadalupe", "lupe", "lupita"],
  ["harold", "harry", "hal"],
  ["walter", "walt", "wally"],
  ["stanley", "stan"],
  ["clifford", "cliff"],
  ["dolores", "lola"],
  ["rosa", "rosie"],
  ["beatriz", "bea"],
  ["kenji", "ken"],
  ["leon", "leo"],
];

const INDEX = new Map<string, Set<number>>();
GROUPS.forEach((g, i) => g.forEach((n) => {
  if (!INDEX.has(n)) INDEX.set(n, new Set());
  INDEX.get(n)!.add(i);
}));

export function normalizeName(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
}

export function firstNamesEquivalent(a: string, b: string): boolean {
  const x = normalizeName(a);
  const y = normalizeName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const gx = INDEX.get(x);
  const gy = INDEX.get(y);
  if (!gx || !gy) return false;
  for (const g of gx) if (gy.has(g)) return true;
  return false;
}
