// Grant records don't always name an organization: the import sums some grants
// up ("Individuals (aggregate)"), and funders write such things as "See
// attached list" or "Various charities".

/** What a label can be made of. An organization's name has some other word in it. */
const GENERIC = new Set(`
  aggregate sundry multiple numerous several various misc miscellaneous other others
  small local public qualified general organized
  individual individuals recipient recipients student students
  scholarship scholarships donation donations contribution contributions grants grantees giving activities
  charity charities charitable organization organizations org orgs 501c3
  schedule schedules statement statements list detail details attached attachment
  paid none unknown anonymous confidential not applicable
  to and under less than each i
`.trim().toUpperCase().split(/\s+/));

const LABELS = [
  /^\W*(VARIOUS|MISC|MISCELLANEOUS)\b/,
  /^\W*(PLEASE )?(SEE|REFER TO) .*\b(ATTACH\w*|SCHEDULES?|STATEMENTS?|STMT|LIST|LISTING|DETAILS?|EXHIBIT)\b/,
  /\bSEE ATTACH/,
  /\b(UP)?ON REQUEST\W*$/,
  /^(INFORMATION|INFO|LIST|DETAILS?|NAMES?) .*\b(ON FILE|AVAILABLE)\b/,
  /^N\/A$/,
];

/** Whether a grant's recipient is a label like those, not an organization's name. */
export function isGranteeLabel(name: string): boolean {
  const upper = name.trim().toUpperCase().replace(/\b501 ?\(?C\)? ?\(?3\)?/g, '501C3');
  if (LABELS.some((label) => label.test(upper))) return true;
  const words = upper.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.every((word) => GENERIC.has(word) || /^\d+$/.test(word));
}
