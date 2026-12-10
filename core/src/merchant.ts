/**
 * Merchant name normalisation.
 *
 * Bank descriptions bury the merchant in boilerplate, e.g.
 *   "PURCHASE   AUTHORIZED ON 10/30 BURGER KING #1000  SPRINGFIELD IL S0000000... CARD 0000"
 * merchantKey() reduces that to a stable grouping key ("BURGER KING") and
 * cleanMerchantName() to something readable ("Burger King").
 */

// Leading bank boilerplate (Wells Fargo, Chase, generic POS/ACH prefixes)
const PREFIXES: RegExp[] = [
  /^(RECURRING PAYMENT|PURCHASE RETURN|PURCHASE|MONEY TRANSFER|NON-WF ATM WITHDRAWAL|ATM WITHDRAWAL|ATM CASH DEPOSIT|EDEPOSIT IN BRANCH\/STORE|BILL PAY|ONLINE TRANSFER)?\s*AUTHORI[ZS]ED ON \d{1,2}\/\d{1,2}\s*/,
  /^(POS PURCHASE|POS DEBIT|POS|DEBIT CARD PURCHASE|DEBIT CARD|CHECKCARD \d{4}|CHECKCARD|CHECK CARD|VISA DDA PUR|DDA PURCHASE|ACH DEBIT|ACH CREDIT|ACH|PREAUTHORIZED DEBIT|ELECTRONIC PAYMENT|ONLINE PAYMENT|PURCHASE)\s+/,
  // Payment facilitator prefixes: SQ *, TST*, PY *, SP , PAYPAL *, CASH APP*
  /^(SQ|TST|PY|SP|PP|PAYPAL|IC|DD|CKE|SQU|GOOGLE|APPLE\.COM\/BILL|AMZN MKTP US|CASH APP)\s?\*\s*/,
  /^SP\s+(?=[A-Z])/,
];

// Trailing noise: WF transaction ids + card suffix, card numbers, ref numbers
const SUFFIXES: RegExp[] = [
  /\s+S\d{9,}\b.*$/,
  /\s+P\d{9,}\b.*$/,
  /\s+CARD\s*\d{4}\b.*$/,
  /\s+X{3,}\d*.*$/,
];

const US_STATES = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));

/** Words that carry no merchant identity */
const STOP_WORDS = new Set(['THE', 'AND', 'INC', 'LLC', 'CO', 'CORP', 'COM', 'WWW', 'PAYMENT', 'PMT', 'PYMT', 'DEBIT', 'CREDIT', 'ONLINE', 'STORE', 'STORES']);

function stripNoise(description: string): string {
  let s = description.toUpperCase().replace(/\s+/g, ' ').trim();
  for (const re of PREFIXES) s = s.replace(re, '');
  for (const re of SUFFIXES) s = s.replace(re, '');
  // Card lines end "<MERCHANT> <CITY or PHONE> <STATE>": drop the location
  // before numbers are stripped, so a phone in the city slot isn't mistaken
  // for a missing city (which would drop a word of the merchant instead)
  const raw = s.split(' ');
  if (raw.length > 2 && US_STATES.has(raw[raw.length - 1])) {
    raw.pop();
    const slot = raw[raw.length - 1];
    if (/\d/.test(slot)) raw.pop();
    else if (raw.length > 1 && raw[raw.length - 2] !== 'OF') raw.pop();
    s = raw.join(' ');
  }
  s = s.replace(/\b\d{3}[-.]?\d{3}[-.]?\d{4}\b/g, ' ');   // phone numbers
  s = s.replace(/[#*]\s*\d+/g, ' ');                       // store numbers
  s = s.replace(/\b[A-Z]*\d[\dA-Z-]*\b/g, ' ');            // tokens containing digits (ids, dates)
  s = s.replace(/\.(COM|NET|ORG)\b/g, ' ');
  s = s.replace(/[^A-Z&' ]/g, ' ').replace(/'/g, '');
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Stable key used to group transactions from the same merchant.
 * Returns '' when nothing meaningful is left.
 */
export function merchantKey(description: string): string {
  const words = stripNoise(description).split(' ').filter(w => w.length > 0);
  return words.slice(0, 3).join(' ');
}

/**
 * Meaningful words of the merchant, for fuzzy matching.
 * @param ignore words to drop (e.g. the account holder's name, home city)
 */
export function merchantTokens(description: string, ignore?: Set<string>): string[] {
  return stripNoise(description)
    .split(' ')
    .filter(w => w.length > 2 && !STOP_WORDS.has(w) && !(ignore && ignore.has(w)));
}

const SMALL_WORDS = new Set(['of', 'and', 'the', 'for', 'at', 'on', 'in', 'to']);
const NAME_NOISE = new Set(['LLC', 'INC', 'CORP', 'CO', 'PAYMENT', 'PMT', 'PYMT', 'PYT', 'CHECKPYMT', 'ACH', 'WEB', 'PPD', 'CCD']);

/**
 * Readable merchant name, e.g. "Burger King". Falls back to the original
 * description when the cleanup would leave nothing.
 * @param ignore words to drop (e.g. the account holder's name), see commonWords()
 */
export function cleanMerchantName(description: string, ignore?: Set<string>): string {
  const words = stripNoise(description).split(' ').filter(Boolean);
  // Keep up to two meaningful words (plus short joiners like "of"), and a third
  // only when it isn't trailing noise such as the account holder's name.
  const kept: string[] = [];
  let meaningful = 0;
  for (let i = 0; i < words.length && meaningful < 3; i++) {
    const w = words[i];
    if (i > 0 && NAME_NOISE.has(w)) continue;
    const isMeaningful = w.length > 2;
    if (meaningful === 2 && (!isMeaningful || (ignore && ignore.has(w)))) break;
    kept.push(w);
    if (isMeaningful) meaningful++;
  }
  const key = (kept.length ? kept : words.slice(0, 3)).join(' ');
  if (!key || key.length < 2) return description.replace(/\s+/g, ' ').trim();
  return key
    .toLowerCase()
    .split(' ')
    .map((w, i) => (i > 0 && SMALL_WORDS.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

/**
 * Words that appear across many unrelated merchants: usually the account
 * holder's own name on ACH lines, or the home city ("SPRINGFIELD", "SALEM").
 * They say nothing about which merchant or category a transaction is.
 */
export function commonWords(transactions: Array<{ description: string }>): Set<string> {
  const merchantsByWord = new Map<string, Set<string>>();
  const merchants = new Set<string>();
  for (const t of transactions) {
    const tokens = merchantTokens(t.description);
    const key = tokens.slice(0, 2).join(' ');
    if (!key) continue;
    merchants.add(key);
    for (const w of tokens) {
      let s = merchantsByWord.get(w);
      if (!s) { s = new Set(); merchantsByWord.set(w, s); }
      if (s.size < 1000) s.add(key);
    }
  }
  const limit = Math.max(8, merchants.size * 0.03);
  const common = new Set<string>();
  for (const [w, s] of merchantsByWord) if (s.size > limit) common.add(w);
  return common;
}

/**
 * Words that trail many different merchants' names, e.g. the account
 * holder's name on ACH lines ("GUARD INS PAYMENT ... SMITH JOHN") or the
 * home city ("DOLLARTREE SALEM"). Used to tidy display names and matching.
 */
export function trailingWords(transactions: Array<{ description: string }>, minMerchants = 4): Set<string> {
  const byWord = new Map<string, Set<string>>();
  for (const t of transactions) {
    const tokens = merchantTokens(t.description);
    if (tokens.length < 3) continue;
    const key = tokens.slice(0, 2).join(' ');
    for (const w of tokens.slice(2)) {
      let s = byWord.get(w);
      if (!s) { s = new Set(); byWord.set(w, s); }
      if (s.size < minMerchants) s.add(key);
    }
  }
  const out = new Set<string>();
  for (const [w, s] of byWord) if (s.size >= minMerchants) out.add(w);
  return out;
}

/** Words to ignore when naming or matching merchants for this user's data */
export function merchantNoiseWords(transactions: Array<{ description: string }>): Set<string> {
  const out = commonWords(transactions);
  for (const w of trailingWords(transactions)) out.add(w);
  return out;
}

/** Words match when equal, or when one is a truncation of the other ("YOUTUBEPREM" / "YOUTUBE") */
function wordsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  return a.length >= 5 && b.length >= 5 && (a.startsWith(b) || b.startsWith(a));
}

/**
 * Share of the smaller word set found in the other (0..1), counting
 * truncated words as matches. Bank descriptions often cut words short.
 */
export function sharedWordRatio(a: Iterable<string>, b: Iterable<string>): number {
  const sa = [...new Set(a)];
  const sb = [...new Set(b)];
  if (!sa.length || !sb.length) return 0;
  const [small, large] = sa.length <= sb.length ? [sa, sb] : [sb, sa];
  let shared = 0;
  for (const w of small) if (large.some(x => wordsMatch(w, x))) shared++;
  return shared / small.length;
}

/**
 * How similar two descriptions are as merchants (0..1): share of the shorter
 * token set found in the other. "Mortgage" vs "ACME MORTGAGE MTG PYT" -> 1.
 */
export function merchantSimilarity(a: string, b: string, ignore?: Set<string>): number {
  return sharedWordRatio(merchantTokens(a, ignore), merchantTokens(b, ignore));
}
