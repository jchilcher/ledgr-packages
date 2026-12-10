/**
 * Average annual spending by household size, from the U.S. Bureau of Labor
 * Statistics Consumer Expenditure Surveys, 2025 (Table 1400, "Size of
 * consumer unit: annual expenditure means"). Public data, bundled so the
 * comparison runs entirely on the user's computer.
 *
 * Values are means (averages), in dollars per year, as published.
 * Note: BLS counts pets inside "Entertainment"; ENTERTAINMENT_EXCLUDING_PETS
 * below removes them so the two can be compared separately.
 */

export type HouseholdSizeKey = '1' | '2' | '3' | '4' | '5+';

export type BenchmarkKey =
  | 'foodAway' | 'foodHome' | 'shelter' | 'utilities' | 'apparel' | 'transportation'
  | 'healthcare' | 'entertainment' | 'pets' | 'personalCare' | 'education' | 'contributions';

export const BLS_CE_2025 = {
  year: 2025,
  source: 'U.S. Bureau of Labor Statistics, Consumer Expenditure Surveys 2025, Table 1400 (size of consumer unit), means',
  url: 'https://www.bls.gov/cex/tables/calendar-year/mean-item-share-average-standard-error/cu-size-2025.xlsx',
  incomeBeforeTaxes: { '1': 56302, '2': 116754, '3': 139044, '4': 164387, '5+': 150648 } as Record<HouseholdSizeKey, number>,
  totalExpenditures: { '1': 50479, '2': 84124, '3': 98214, '4': 108233, '5+': 114427 } as Record<HouseholdSizeKey, number>,
  categories: {
    foodAway: { '1': 2308, '2': 4188, '3': 4700, '4': 6139, '5+': 6172 },
    foodHome: { '1': 3385, '2': 6249, '3': 7723, '4': 8912, '5+': 12008 },
    shelter: { '1': 14172, '2': 17873, '3': 19680, '4': 21804, '5+': 19126 },
    utilities: { '1': 3170, '2': 5123, '3': 5804, '4': 6262, '5+': 6799 },
    apparel: { '1': 969, '2': 1905, '3': 2584, '4': 2816, '5+': 3727 },
    transportation: { '1': 7098, '2': 14093, '3': 16475, '4': 18641, '5+': 20448 },
    healthcare: { '1': 4218, '2': 7817, '3': 6658, '4': 7284, '5+': 7694 },
    // Entertainment total minus pets (BLS includes pets in entertainment)
    entertainment: { '1': 2248 - 560, '2': 4261 - 1091, '3': 5877 - 1021, '4': 4125 - 834, '5+': 6645 - 2283 },
    pets: { '1': 560, '2': 1091, '3': 1021, '4': 834, '5+': 2283 },
    personalCare: { '1': 571, '2': 1051, '3': 1197, '4': 1254, '5+': 1403 },
    education: { '1': 850, '2': 965, '3': 3004, '4': 2865, '5+': 2154 },
    contributions: { '1': 1898, '2': 2797, '3': 2011, '4': 1657, '5+': 2545 },
  } as Record<BenchmarkKey, Record<HouseholdSizeKey, number>>,
};

export const BENCHMARK_LABELS: Record<BenchmarkKey, string> = {
  foodAway: 'Eating out',
  foodHome: 'Groceries',
  shelter: 'Housing (mortgage/rent, upkeep)',
  utilities: 'Utilities, phone, internet',
  apparel: 'Clothing',
  transportation: 'Transportation',
  healthcare: 'Healthcare',
  entertainment: 'Entertainment & subscriptions',
  pets: 'Pets',
  personalCare: 'Personal care',
  education: 'Education',
  contributions: 'Giving & gifts',
};

/** Which benchmark a user category belongs to, by name (null = not comparable, e.g. "Shopping") */
export function benchmarkKeyForCategory(name: string): BenchmarkKey | null {
  const n = name.toLowerCase();
  if (/dining|restaurant|coffee|fast food|take ?out|eating out|food away/.test(n)) return 'foodAway';
  if (/grocer|supermarket|food at home/.test(n)) return 'foodHome';
  if (/mortgage|rent\b|housing|home improvement|home repair|hoa|property tax/.test(n)) return 'shelter';
  if (/utilit|electric|water|sewer|trash|internet|phone|mobile|cable/.test(n)) return 'utilities';
  if (/cloth|apparel|shoe/.test(n)) return 'apparel';
  if (/transport|fuel|\bgas\b|auto|car\b|parking|toll|rideshare|uber|lyft/.test(n)) return 'transportation';
  if (/health|medical|pharmac|dental|vision|doctor/.test(n)) return 'healthcare';
  if (/pet|veterinar|\bvet\b/.test(n)) return 'pets';
  if (/entertain|subscription|streaming|hobb|games|fitness|gym/.test(n)) return 'entertainment';
  if (/personal care|hair|beauty|salon|barber/.test(n)) return 'personalCare';
  if (/education|tuition|school/.test(n)) return 'education';
  if (/charit|donat|church|tithe|gift/.test(n)) return 'contributions';
  return null;
}

export function householdSizeKey(size: number): HouseholdSizeKey {
  if (size <= 1) return '1';
  if (size >= 5) return '5+';
  return String(Math.round(size)) as HouseholdSizeKey;
}
