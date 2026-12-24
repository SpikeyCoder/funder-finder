// The 26 NTEE major groups, the IRS's letters for a nonprofit's field of work.
// Every page that shows or saves a letter uses this list: the letters are what
// funders are matched on, so a wrong label saves the wrong field.

export const NTEE_CATEGORIES = [
  { code: 'A', label: 'Arts, Culture & Humanities' },
  { code: 'B', label: 'Education' },
  { code: 'C', label: 'Environment' },
  { code: 'D', label: 'Animal-Related' },
  { code: 'E', label: 'Health Care' },
  { code: 'F', label: 'Mental Health & Crisis Intervention' },
  { code: 'G', label: 'Diseases, Disorders & Medical Disciplines' },
  { code: 'H', label: 'Medical Research' },
  { code: 'I', label: 'Crime & Legal' },
  { code: 'J', label: 'Employment' },
  { code: 'K', label: 'Food, Agriculture & Nutrition' },
  { code: 'L', label: 'Housing & Shelter' },
  { code: 'M', label: 'Public Safety & Disaster Preparedness' },
  { code: 'N', label: 'Recreation & Sports' },
  { code: 'O', label: 'Youth Development' },
  { code: 'P', label: 'Human Services' },
  { code: 'Q', label: 'International & Foreign Affairs' },
  { code: 'R', label: 'Civil Rights & Social Action' },
  { code: 'S', label: 'Community Improvement' },
  { code: 'T', label: 'Philanthropy & Grantmaking' },
  { code: 'U', label: 'Science & Technology' },
  { code: 'V', label: 'Social Science' },
  { code: 'W', label: 'Public & Societal Benefit' },
  { code: 'X', label: 'Religion-Related' },
  { code: 'Y', label: 'Mutual & Membership Benefit' },
  { code: 'Z', label: 'Unknown' },
];

/** The label of a full code such as "P20", or the code when it has none. */
export function nteeLabel(code: string): string {
  return NTEE_CATEGORIES.find((c) => c.code === code[0]?.toUpperCase())?.label ?? code;
}

/** A field of work in words: a letter's label, or the words someone typed. */
export function fieldOfWorkLabel(field: string): string {
  return field.length === 1 ? nteeLabel(field) : field;
}

/**
 * What match-funders should look for: the project's description or, without
 * one, its name, fields and keywords. A description goes alone, since that
 * function searches on a few of the longest words, which labels would win. The
 * fields and keywords never go in its `keywords`: those are terms to avoid.
 */
export function projectMission(
  project: { name: string; description?: string | null; fields?: string[] | null; keywords?: string[] | null },
): string {
  const { name, description, fields, keywords } = project;
  return description?.trim() ||
    [...new Set([name.trim(), ...(fields ?? []).map(fieldOfWorkLabel), ...(keywords ?? [])])].filter(Boolean).join(', ');
}
