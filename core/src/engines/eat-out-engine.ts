/**
 * Eat-out swaps: where eating-out money goes (by place) and what swapping some
 * visits for home cooking would save. Works from any user's dining
 * transactions. Ideas are short, general facts about a type of food (keyed
 * off common restaurant types, never particular places), shown on request.
 */
import { cleanMerchantName, merchantTokens } from '../merchant';

export type EatOutType =
  | 'coffee' | 'mexican' | 'pizza' | 'burgers' | 'subs' | 'breakfast'
  | 'chicken' | 'asian' | 'delivery' | 'other';

interface TypeRule { type: EatOutType; pattern: RegExp; idea: string }

/** Checked in order: delivery apps first, since they wrap any restaurant */
const TYPE_RULES: TypeRule[] = [
  { type: 'delivery', pattern: /\b(DOORDASH|DD ?DOORDASH|UBER ?EATS|GRUBHUB|POSTMATES|SEAMLESS|CAVIAR|INSTACART)\b/i,
    idea: 'Delivery adds fees, tips and menu markups, often 30% or more over the menu price.' },
  { type: 'coffee', pattern: /\b(COFFEE|COF|COFF|COFFE|CAFE|CAFFE|ESPRESSO|STARBUCKS|DUNKIN|DUTCH BROS|PEETS?|CARIBOU|TIM HORTONS|SCOOTERS|BIGGBY|ROASTERS?|TEA|BOBA)\b/i,
    idea: 'Coffee drinks made at home usually cost about $1 each.' },
  { type: 'mexican', pattern: /\b(CHIPOTLE|QDOBA|MOES|TACO|TACOS|BURRITO|DEL TACO|MEXICAN|CANTINA|TAQUERIA|POLLO)\b/i,
    idea: 'Burrito bowls batch-cook well and cost about $3–4 a serving at home.' },
  { type: 'pizza', pattern: /\b(PIZZA|PIZZERIA|LITTLE CAESARS|DOMINOS?|PAPA JOHNS?|PAPA MURPHYS|MARCOS|HUNGRY HOWIES)\b/i,
    idea: 'Homemade or frozen pizza usually costs a few dollars a pie.' },
  { type: 'burgers', pattern: /\b(BURGERS?|MCDONALDS|MCDONALD|WENDYS|SONIC|WHATABURGER|IN N OUT|FIVE GUYS|JACK IN THE BOX|CARLS|HARDEES|CULVERS|SHAKE SHACK|SMASHBURGER|ARBYS|WHITE CASTLE|DAIRY QUEEN)\b/i,
    idea: 'Burgers and fries made at home cost roughly a third as much.' },
  { type: 'subs', pattern: /\b(SUBWAY|JIMMY JOHNS|JERSEY MIKES|FIREHOUSE|POTBELLY|SUBS?|DELI|SANDWICH(ES)?|HOAGIES?)\b/i,
    idea: 'Sandwiches made from deli supplies cost about $2–3 each.' },
  { type: 'breakfast', pattern: /\b(FIRST WATCH|IHOP|DENNYS|WAFFLE|BREAKFAST|BRUNCH|EINSTEIN|BAGELS?|PANERA|CRACKER BARREL|EGG|PANCAKE|DONUTS?)\b/i,
    idea: 'Breakfast dishes are among the cheapest meals to make at home.' },
  { type: 'chicken', pattern: /\b(CHICK FIL A|CHICKFILA|POPEYES|KFC|WINGSTOP|RAISING CANES|CANES|WINGS|CHICKEN|ZAXBYS|BOJANGLES)\b/i,
    idea: 'Oven or air-fried chicken costs roughly a third as much.' },
  { type: 'asian', pattern: /\b(PANDA EXPRESS|PANDA|CHINESE|WOK|PHO|THAI|SUSHI|TERIYAKI|RAMEN|POKE|HIBACHI|NOODLES?|PF CHANGS|PEI WEI)\b/i,
    idea: 'Stir-fries and rice bowls cost about $2–4 a serving at home.' },
];

export function eatOutType(description: string): { type: EatOutType; idea: string | null } {
  const text = description.replace(/['’]/g, '').replace(/-/g, ' ').replace(/\s+/g, ' ');
  for (const r of TYPE_RULES) if (r.pattern.test(text)) return { type: r.type, idea: r.idea };
  return { type: 'other', idea: null };
}

export interface EatOutPlace {
  name: string;
  type: EatOutType;
  idea: string | null;
  /** Average per month over the window (positive cents) */
  monthly: number;
  visitsPerMonth: number;
  /** Average per visit (positive cents) */
  perVisit: number;
  /** Spent so far this month (positive cents) */
  thisMonth: number;
  /** Saved per month if `swapShare` of visits were made at home */
  savingsPerMonth: number;
}

export interface EatOutSwaps {
  months: number;
  monthlyTotal: number;
  visitsPerMonth: number;
  places: EatOutPlace[];
  /** Total saved per month if `swapShare` of visits everywhere were made at home */
  savingsPerMonth: number;
  swapShare: number;
  homeCostShare: number;
  /** This month so far, and what's usual by this day of the month */
  thisMonth: { spent: number; usualByToday: number; dayOfMonth: number; daysInMonth: number };
}

export interface EatOutOptions {
  windowStart: Date;
  windowEnd: Date;
  months: number;
  asOf?: Date;
  /** Share of visits swapped for a home version (default 0.5) */
  swapShare?: number;
  /** Home version's cost as a share of the restaurant price (default 0.3) */
  homeCostShare?: number;
  /** Words to drop from names (e.g. the account holder's name) */
  ignoreWords?: Set<string>;
  /** Places to show (default 8) */
  limit?: number;
}

/**
 * @param transactions dining transactions (spending is negative); hidden and
 * transfer rows should already be left out
 */
export function eatOutSwaps(
  transactions: Array<{ date: Date; amount: number; description: string }>,
  options: EatOutOptions
): EatOutSwaps {
  const asOf = options.asOf ?? new Date();
  const swapShare = options.swapShare ?? 0.5;
  const homeCostShare = options.homeCostShare ?? 0.3;
  const months = Math.max(1, options.months);
  const monthStart = new Date(asOf.getFullYear(), asOf.getMonth(), 1);

  interface Acc { names: Map<string, number>; total: number; days: Set<string>; thisMonth: number; type: EatOutType; idea: string | null }
  const groups = new Map<string, Acc>();
  let thisMonthTotal = 0;
  for (const t of transactions) {
    const d = new Date(t.date);
    const inWindow = d >= options.windowStart && d < options.windowEnd;
    const inMonth = d >= monthStart && d <= asOf;
    if (!inWindow && !inMonth) continue;
    const spent = -t.amount; // refunds reduce the total
    // Locations of one chain share their first meaningful word
    const key = merchantTokens(t.description, options.ignoreWords)[0] ?? t.description.toLowerCase();
    const g = groups.get(key) ?? { names: new Map(), total: 0, days: new Set(), thisMonth: 0, ...eatOutType(t.description) };
    const name = cleanMerchantName(t.description, options.ignoreWords);
    g.names.set(name, (g.names.get(name) ?? 0) + 1);
    if (inWindow) {
      g.total += spent;
      if (spent > 0) g.days.add(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`);
    }
    if (inMonth) { g.thisMonth += spent; thisMonthTotal += spent; }
    groups.set(key, g);
  }

  const keep = 1 - homeCostShare;
  const places: EatOutPlace[] = [...groups.values()]
    .filter(g => g.total > 0)
    .map(g => {
      const monthly = Math.round(g.total / months);
      const visits = g.days.size / months;
      return {
        name: [...g.names].sort((a, b) => b[1] - a[1])[0][0],
        type: g.type,
        idea: g.idea,
        monthly,
        visitsPerMonth: Math.round(visits * 10) / 10,
        perVisit: g.days.size ? Math.round(g.total / g.days.size) : 0,
        thisMonth: Math.max(0, Math.round(g.thisMonth)),
        savingsPerMonth: Math.round(monthly * swapShare * keep),
      };
    })
    .sort((a, b) => b.monthly - a.monthly);

  const monthlyTotal = places.reduce((s, p) => s + p.monthly, 0);
  const visits = places.reduce((s, p) => s + p.visitsPerMonth, 0);
  const daysInMonth = new Date(asOf.getFullYear(), asOf.getMonth() + 1, 0).getDate();
  return {
    months,
    monthlyTotal,
    visitsPerMonth: Math.round(visits * 10) / 10,
    places: places.slice(0, options.limit ?? 8),
    savingsPerMonth: Math.round(monthlyTotal * swapShare * keep),
    swapShare,
    homeCostShare,
    thisMonth: {
      spent: Math.max(0, Math.round(thisMonthTotal)),
      usualByToday: Math.round(monthlyTotal * asOf.getDate() / daysInMonth),
      dayOfMonth: asOf.getDate(),
      daysInMonth,
    },
  };
}
