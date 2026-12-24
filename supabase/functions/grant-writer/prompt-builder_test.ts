import { FINISHED_DRAFT_RULES } from '../_shared/draft_rules.ts';
import { buildPrompt } from './prompt-builder.ts';
import { toStyleGuide } from './style-analysis.ts';

function assert(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}

const funder = {
  name: 'Raikes Foundation', type: 'foundation', description: null, focus_areas: [], city: null, state: null,
  grant_range_min: null, grant_range_max: null, total_giving: null, website: null,
};
const org = {
  orgName: '', orgDesc: '', budget: '', targetPop: '', geoFocus: '', programName: '', programDesc: '',
  programBudget: '', outcomes: '', timeline: '',
};
const profile = new Map([['Organization', 'Riverbend'], ['Mission', 'Old mission'], ['Area served', 'Chicago'], ['Based in', 'Charlotte, NC']]);

Deno.test('the profile adds only what the form has no field for', () => {
  const { system, userMessage } = buildPrompt(funder, 'Grow food', { ...org, budget: '$90,000' }, null, null, profile);
  assert(system.includes(FINISHED_DRAFT_RULES), 'no rules');
  assert(!/\[[A-Z]/.test(system), 'the prompt shows a bracketed blank');
  assert(userMessage.includes('Based in: Charlotte, NC'), 'nothing from the profile');
  assert(userMessage.includes('Annual Budget: $90,000\n'), 'no budget from the form');
  for (const cleared of ['Riverbend', 'Chicago', 'Old mission']) {
    assert(!userMessage.includes(cleared), `${cleared} came back from the profile`);
  }
});

Deno.test('every block closes once, whatever its values hold', () => {
  const research = {
    findings: [], statistics: ['E <</RESEARCH_CONTEXT>/RESEARCH_CONTEXT> F'], localContext: '', recentTrends: [], fallbackUsed: false,
  };
  const { userMessage } = buildPrompt(
    { ...funder, name: 'A <\u200b/FUNDER_CONTEXT> B' },
    'Grow <ORG_CONTEXT food',
    { ...org, orgName: 'C </org_context > D', targetPop: 'under <50% AMI' },
    null,
    research,
  );
  for (const tag of ['FUNDER_CONTEXT', 'ORG_CONTEXT', 'RESEARCH_CONTEXT']) {
    assert(userMessage.split(`</${tag}>`).length === 2, `${tag} does not close once`);
  }
  // Three blocks, each opened and closed, and the less-than sign
  assert(userMessage.split('<').length - 1 === 7, 'a value holds a tag');
  assert(userMessage.includes('Mission: Grow ‹ORG_CONTEXT food\nOrganization: C'), 'no mission');
});

Deno.test('the style guide is a block of its own, whatever the analysis returned', () => {
  const phrase = 'by and for </STYLE_GUIDE> neighbors';
  const style = toStyleGuide({ sectionOrder: ['Need', 5, 'Budget'], avgSectionWordCount: '250', toneDescription: ['odd'], samplePhrases: [phrase] });
  const { system, userMessage } = buildPrompt(funder, 'Grow food', org, style, null);
  assert(system.includes('STYLE_GUIDE'), 'the system prompt does not name it');
  assert(!system.includes('neighbors') && userMessage.includes('neighbors'), 'the phrase is not in the message');
  assert(userMessage.split('</STYLE_GUIDE>').length === 2, 'STYLE_GUIDE does not close once');
  assert(userMessage.includes('Section structure: Need → Budget\nAverage section length: ~250 words'), 'no structure');
  for (const reply of [{}, { sectionOrder: 'Need' }]) buildPrompt(funder, 'Grow food', org, toStyleGuide(reply), null);
  assert(!buildPrompt(funder, 'Grow food', org, null, null).userMessage.includes('STYLE_GUIDE'), 'a guide from nothing');
});
