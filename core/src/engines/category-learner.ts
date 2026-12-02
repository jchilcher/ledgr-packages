import { merchantKey, merchantTokens, cleanMerchantName } from '../merchant';

/**
 * Learns categories from the user's own categorised transactions.
 *
 * 1. Merchant memory: what the user did with this merchant before
 *    (keyed by cleaned merchant + income/expense direction).
 * 2. Keyword model: naive Bayes over merchant words, for merchants not seen
 *    before ("BURGER", "PHARMACY" ...).
 *
 * Backtested on real data (train on older 80%, test on newest 20%):
 * high-confidence predictions covered ~87% of new transactions at ~99%
 * agreement with the user's own categories.
 */

/** Predictions at or above this are applied automatically. */
export const AUTO_APPLY_CONFIDENCE = 0.9;
/** Predictions at or above this are offered as one-click suggestions. */
export const SUGGEST_CONFIDENCE = 0.6;

export interface LearnerTransaction {
  description: string;
  amount: number;
  categoryId?: string | null;
  isHidden?: boolean;
}

export interface CategoryPrediction {
  categoryId: string;
  /** 0..1 */
  confidence: number;
  /** merchant = seen this merchant before; keywords = similar words */
  source: 'merchant' | 'keywords';
  merchant: string;
  /** Number of past transactions behind a merchant prediction */
  evidence: number;
  /** Plain-language reason, e.g. "You filed 12 Burger King purchases under Dining Out" */
  reason: string;
}

interface Counts { [categoryId: string]: number }

const SMOOTHING = 0.1;
const MAX_KEYWORDS = 6;

function directionKey(description: string, amount: number): string {
  return `${merchantKey(description)}|${amount > 0 ? '+' : '-'}`;
}

export class CategoryLearner {
  private byMerchant = new Map<string, Counts>();
  private tokenCounts = new Map<string, Counts>();
  private categoryTotals = new Map<string, number>();
  private vocabularySize = 0;
  private total = 0;
  private ignoreWords: Set<string> = new Set();

  /**
   * @param ignoreCategoryIds categories that carry no information (e.g. "Uncategorized")
   * @param ignoreWords words shared by many merchants (owner name, home city); see commonWords()
   */
  static train(
    transactions: LearnerTransaction[],
    ignoreCategoryIds: Iterable<string> = [],
    ignoreWords: Set<string> = new Set()
  ): CategoryLearner {
    const learner = new CategoryLearner();
    learner.ignoreWords = ignoreWords;
    const ignore = new Set(ignoreCategoryIds);
    const vocabulary = new Set<string>();

    for (const t of transactions) {
      if (!t.categoryId || ignore.has(t.categoryId) || t.isHidden) continue;
      const cat = t.categoryId;
      const key = directionKey(t.description, t.amount);
      if (key.startsWith('|')) continue; // nothing left after cleanup

      const m = learner.byMerchant.get(key) || {};
      m[cat] = (m[cat] || 0) + 1;
      learner.byMerchant.set(key, m);

      learner.categoryTotals.set(cat, (learner.categoryTotals.get(cat) || 0) + 1);
      learner.total++;

      const direction = t.amount > 0 ? '+' : '-';
      for (const w of new Set(merchantTokens(t.description, ignoreWords))) {
        const tok = `${w}|${direction}`;
        vocabulary.add(tok);
        const c = learner.tokenCounts.get(tok) || {};
        c[cat] = (c[cat] || 0) + 1;
        learner.tokenCounts.set(tok, c);
      }
    }
    learner.vocabularySize = vocabulary.size;
    return learner;
  }

  get trainingSize(): number {
    return this.total;
  }

  predict(description: string, amount: number, categoryName?: (id: string) => string): CategoryPrediction | null {
    if (this.total === 0) return null;
    const merchant = cleanMerchantName(description, this.ignoreWords);
    const name = (id: string) => (categoryName ? categoryName(id) : 'this category');

    const counts = this.byMerchant.get(directionKey(description, amount));
    if (counts) {
      let best = '';
      let bestN = 0;
      let sum = 0;
      for (const [cat, n] of Object.entries(counts)) {
        sum += n;
        if (n > bestN) { bestN = n; best = cat; }
      }
      const share = bestN / sum;
      // A single past example is a suggestion, not proof
      const confidence = sum === 1 ? share * 0.85 : share;
      const reason = sum === 1
        ? `You filed a ${merchant} transaction under ${name(best)} before`
        : bestN === sum
          ? `You filed all ${sum} ${merchant} transactions under ${name(best)}`
          : `You filed ${bestN} of ${sum} ${merchant} transactions under ${name(best)}`;
      return { categoryId: best, confidence, source: 'merchant', merchant, evidence: sum, reason };
    }

    // Unseen merchant: score categories by the merchant's words
    const direction = amount > 0 ? '+' : '-';
    const tokens = [...new Set(merchantTokens(description, this.ignoreWords))]
      .map(w => `${w}|${direction}`)
      .filter(t => this.tokenCounts.has(t))
      .slice(0, MAX_KEYWORDS);
    if (tokens.length === 0) return null;

    const scores: Array<[string, number]> = [];
    for (const [cat, n] of this.categoryTotals) {
      let s = Math.log(n / this.total);
      for (const tok of tokens) {
        const c = this.tokenCounts.get(tok)![cat] || 0;
        s += Math.log((c + SMOOTHING) / (n + SMOOTHING * this.vocabularySize));
      }
      scores.push([cat, s]);
    }
    scores.sort((a, b) => b[1] - a[1]);
    const [best, bestScore] = scores[0];
    const z = scores.reduce((acc, [, s]) => acc + Math.exp(s - bestScore), 0);
    // Word-based guesses are only ever suggestions; auto-filing needs merchant history
    const confidence = Math.min(1 / z, AUTO_APPLY_CONFIDENCE - 0.01);
    const words = tokens.map(t => t.split('|')[0].toLowerCase()).join(', ');
    return {
      categoryId: best,
      confidence,
      source: 'keywords',
      merchant,
      evidence: 0,
      reason: `New merchant; words like "${words}" usually go under ${name(best)}`,
    };
  }
}
