/**
 * draft_rules.ts — What both draft writers (grant-writer and ai-draft) tell the
 * model about details nobody gave it, and what they know from the profile.
 */

/** The rules that make a draft read as finished, with nothing left to fill in. */
export const FINISHED_DRAFT_RULES = `FILLING IN DETAILS:
- The draft must read as finished. Never leave a blank or a placeholder, never write "TBD" or "insert ... here", and never use square brackets for anything, including checkboxes and links.
- Use every detail in the context. When a detail about the PLANNED work isn't given (number of participants, activities, schedule, targets, evaluation, staffing roles, budget lines, amount requested), decide on a specific, realistic one that fits the organization's size and mission and the funder's giving, and write it as the plan.
- Amount requested: use the amount given. Otherwise propose one within the funder's grant range, or, without a range, one that is modest beside both the organization's budget and the funder's giving. Budget lines must add up to it exactly.
- Schedule: use the dates given. Otherwise count from the award (Month 1, Months 2-3).
- Never invent facts about the PAST or PRESENT: results so far, people served, years of operation, awards, partners, names of people, quotes, addresses or letters of support. Write around what isn't known, without saying that it is missing. If the organization has no name in the context, call it "our organization".
- Take statistics only from the research provided. Name the source given with each one, and never name a source that isn't given. Without a figure from the research, make the case without one.
- Finish with a section "## Before You Submit": a short list of plain "- " lines naming each figure, date or plan you decided on, so the organization can confirm it, any past results worth adding, and what to check against the funder's own guidelines (eligibility, deadline, length, format, attachments).`;

/** The user_profiles columns the facts below come from. */
export interface OrgProfile {
  organization_name?: string | null;
  mission_statement?: string | null;
  org_type?: string | null;
  fields_of_work?: string[] | null;
  budget_range?: string | null;
  city?: string | null;
  state?: string | null;
  county?: string | null;
  location_served?: string | null;
}

// Both vocabularies of user_profiles.budget_range, as src/lib/budgetRanges.ts has them
const BUDGET_LABELS = new Map([
  ['0-250k', 'Under $250,000'],
  ['250k-1m', '$250,000 - $1,000,000'],
  ['1m-5m', '$1,000,000 - $5,000,000'],
  ['5m-10m', '$5,000,000 - $10,000,000'],
  ['10m-50m', '$10,000,000 - $50,000,000'],
  ['50m+', '$50,000,000+'],
  ['under_250k', 'Under $250,000'],
  ['250k_1m', '$250,000 - $1,000,000'],
  ['1m_5m', '$1,000,000 - $5,000,000'],
  ['over_5m', 'Over $5,000,000'],
]);

const ORG_TYPES = new Map([
  ['501c3', '501(c)(3) nonprofit'],
  ['501c4', '501(c)(4) social welfare organization'],
  ['foundation', 'Foundation'],
  ['fiscal', 'Fiscally sponsored project'],
]);

const clean = (value: string | null | undefined) => value?.trim() || '';

/** Fields of work, without the bare NTEE letters some forms save: they mean nothing in a proposal. */
export const fieldsInWords = (fields: string[] | null | undefined) =>
  (fields ?? []).filter((field) => field.trim().length > 1).join(', ');

/** What the profile says about the organization, by label. Empty fields are left out. */
export function profileFacts(profile: OrgProfile | null | undefined): Map<string, string> {
  const facts = new Map<string, string>();
  if (!profile) return facts;
  const add = (label: string, value: string) => { if (value) facts.set(label, value); };
  add('Organization', clean(profile.organization_name));
  add('Mission', clean(profile.mission_statement));
  add('Organization type', ORG_TYPES.get(clean(profile.org_type)) ?? '');
  add('Fields of work', fieldsInWords(profile.fields_of_work));
  add('Annual budget', BUDGET_LABELS.get(clean(profile.budget_range)) ?? '');
  add('Based in', [profile.city, profile.county, profile.state].map(clean).filter(Boolean).join(', '));
  add('Area served', clean(profile.location_served));
  return facts;
}

/** Whether a name typed for a draft is the profile's organization. A blank says nothing either way. */
export function isProfileOrg(typedName: string | null | undefined, profile: OrgProfile | null | undefined): boolean {
  const typed = clean(typedName).toLowerCase();
  const own = clean(profile?.organization_name).toLowerCase();
  return typed !== '' && typed === own;
}
