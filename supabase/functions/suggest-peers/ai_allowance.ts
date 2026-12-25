/**
 * How much AI suggest-peers uses in a day. Past it, or when it can't be
 * checked, search terms come from the mission's own words instead.
 */
import { authFromRequest } from '../_shared/auth.ts';
import { withinDailyAllowance } from '../_shared/rate_limit.ts';

/** Shared by everyone who isn't signed in. */
export const SIGNED_OUT_PER_DAY = 200;
export const PER_ACCOUNT_PER_DAY = 300;
/** Shared by all accounts. */
export const ACCOUNTS_PER_DAY = 500;

/** The most of each field that the prompt quotes. */
const LONGEST = { mission: 4000, locationServed: 300, budgetBand: 50 };

export function forPrompt(field: keyof typeof LONGEST, text: string): string {
  return text.slice(0, LONGEST[field]);
}

/** Counts one use of AI by this caller, and says whether they may have it. */
export async function mayUseAI(req: Request): Promise<boolean> {
  const userId = await authFromRequest(req).then((auth) => auth.userId, () => null);
  if (!userId) return withinDailyAllowance('suggest-peers-ai:signed-out', SIGNED_OUT_PER_DAY);
  // The account's own first, so what it is refused doesn't count for the others
  return await withinDailyAllowance(`suggest-peers-ai:account:${userId}`, PER_ACCOUNT_PER_DAY) &&
    await withinDailyAllowance('suggest-peers-ai:accounts', ACCOUNTS_PER_DAY);
}
