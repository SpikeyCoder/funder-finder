/**
 * research.ts — Deep research for grant narratives.
 *
 * Uses Tavily Search API for real-time web data, falls back to a
 * Claude-generated research block if Tavily is unavailable or thin.
 */

import { block } from './prompt_block.ts';
import { namesPlace } from './places.ts';
import { CLAUDE_REQUEST, claudeHeaders, textFromMessage } from './claude.ts';

export interface ResearchFinding {
  topic: string;
  summary: string;
  source: string;
  url: string;
}

export interface ResearchData {
  findings: ResearchFinding[];
  statistics: string[];
  localContext: string;
  recentTrends: string[];
  fallbackUsed: boolean;
}

// ── Tavily web search ───────────────────────────────────────────────────────

async function tavilySearch(
  query: string,
  apiKey: string,
): Promise<{ title: string; url: string; content: string }[]> {
  try {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        query,
        search_depth: 'advanced',
        include_answer: false,
        max_results: 4,
      }),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.results || []).map((r: any) => ({
      title: r.title || '',
      url: r.url || '',
      content: r.content || '',
    }));
  } catch {
    return [];
  }
}

// ── Build search queries from mission context ───────────────────────────────

function buildSearchQueries(
  mission: string,
  geoFocus: string,
  targetPop: string,
): string[] {
  // Extract key phrases (simple keyword extraction)
  const missionLower = mission.toLowerCase();
  const geo = geoFocus || '';
  const pop = targetPop || '';

  const queries: string[] = [];

  // Issue-area statistics
  queries.push(`${mission.slice(0, 100)} statistics data 2024 2025`);

  // Local/regional need
  if (geo) {
    queries.push(`${geo} community needs assessment nonprofit 2024`);
  }

  // Target population needs
  if (pop) {
    queries.push(`"${pop}" needs research outcomes data`);
  }

  // Funding trends
  queries.push(`nonprofit funding trends ${missionLower.includes('education') ? 'education' : missionLower.includes('health') ? 'health' : 'social services'} 2024 2025`);

  return queries.slice(0, 4);
}

/** *text* by sentence. A point inside a number ("12.5%") or an abbreviation ("U.S. households") doesn't end one. */
export const sentencesOf = (text: string) => text.split(/[.!?]+(?=\s+[^\sa-z]|\s*$)/);

// ── Compile results into structured research data ───────────────────────────

function compileResearch(
  allResults: { query: string; results: { title: string; url: string; content: string }[] }[],
  geoFocus: string,
): ResearchData {
  const findings: ResearchFinding[] = [];
  const statistics: string[] = [];
  const trends: string[] = [];
  const local: string[] = [];

  for (const { query, results } of allResults) {
    for (const r of results) {
      // What the draft has to name when it uses anything from this page
      const source = `(source: ${r.title}, ${r.url})`;
      // Add as finding
      findings.push({
        topic: query.slice(0, 60),
        summary: r.content.slice(0, 300),
        source: r.title,
        url: r.url,
      });

      // Extract numeric facts (sentences with numbers/percentages)
      const sentences = sentencesOf(r.content);
      for (const s of sentences) {
        if (/\d+%|\$[\d,]+|\d+\s*(million|billion|thousand)/i.test(s) && s.trim().length > 20) {
          statistics.push(`${s.trim()} ${source}`);
        }
      }

      // Geographic context
      if (geoFocus && namesPlace(r.content, geoFocus)) {
        local.push(`${r.content.slice(0, 200).trim()} ${source}`);
      }

      // Trends (sentences with trend keywords)
      for (const s of sentences) {
        if (/trend|growing|increasing|rising|declining|emerging|shift/i.test(s) && s.trim().length > 20) {
          trends.push(`${s.trim()} ${source}`);
        }
      }
    }
  }

  return {
    findings: findings.slice(0, 12),
    statistics: [...new Set(statistics)].slice(0, 10),
    localContext: [...new Set(local)].slice(0, 3).join('\n') || 'No location-specific data found.',
    recentTrends: [...new Set(trends)].slice(0, 6),
    fallbackUsed: false,
  };
}

// ── Claude fallback research ────────────────────────────────────────────────

/** The strings in a list the model wrote, which may not be the list it was asked for. */
export const strings = (list: unknown): string[] =>
  Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];

async function claudeFallbackResearch(
  mission: string,
  geoFocus: string,
  targetPop: string,
  anthropicApiKey: string,
): Promise<ResearchData> {
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: claudeHeaders(anthropicApiKey),
      body: JSON.stringify({
        ...CLAUDE_REQUEST,
        max_tokens: 8000,
        system: `You are a nonprofit research assistant. Provide factual context to support a grant proposal. Return ONLY valid JSON.`,
        messages: [
          {
            role: 'user',
            content: `Provide research context for a grant proposal with this mission: "${mission}"
Geographic focus: ${geoFocus || 'not specified'}
Target population: ${targetPop || 'not specified'}

Return JSON:
{
  "statistics": ["5-8 relevant statistics with approximate numbers"],
  "localContext": "2-3 sentences about the local/regional context",
  "recentTrends": ["3-5 recent trends in this issue area"],
  "caveat": "Based on available knowledge; verify specific figures before submitting."
}`,
          },
        ],
      }),
    });

    if (!res.ok) throw new Error(`Claude API ${res.status}`);
    const data = await res.json();
    const text = textFromMessage(data) || '{}';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch?.[0] || '{}');

    return {
      findings: [],
      statistics: strings(parsed.statistics),
      localContext: typeof parsed.localContext === 'string' ? parsed.localContext : '',
      recentTrends: strings(parsed.recentTrends),
      fallbackUsed: true,
    };
  } catch (err) {
    console.error('Claude fallback research failed:', err);
    return {
      findings: [],
      statistics: [],
      localContext: '',
      recentTrends: [],
      fallbackUsed: true,
    };
  }
}

// ── Main export ─────────────────────────────────────────────────────────────

export async function performResearch(
  mission: string,
  geoFocus: string,
  targetPop: string,
  tavilyApiKey: string | undefined,
  anthropicApiKey: string,
): Promise<ResearchData> {
  // Try Tavily first
  if (tavilyApiKey) {
    const queries = buildSearchQueries(mission, geoFocus, targetPop);
    const allResults = await Promise.all(
      queries.map(async (query) => ({
        query,
        results: await tavilySearch(query, tavilyApiKey),
      })),
    );

    const totalResults = allResults.reduce((sum, r) => sum + r.results.length, 0);

    if (totalResults >= 3) {
      return compileResearch(allResults, geoFocus);
    }

    console.log(`Tavily returned only ${totalResults} results, falling back to Claude`);
  }

  // Fallback to Claude knowledge
  return claudeFallbackResearch(mission, geoFocus, targetPop, anthropicApiKey);
}

/** How to use the research: for the system prompt, since what the data block says is never followed. */
export function researchRules(research: ResearchData | null): string {
  if (!researchContext(research)) return '';
  return research!.fallbackUsed
    ? 'RESEARCH: the figures in RESEARCH_CONTEXT are recalled from general knowledge, not verified, and have no source. Use a figure only in approximate terms, never credit it to a source, and list it under "Before You Submit" as one to verify.'
    : 'RESEARCH: use the facts and statistics in RESEARCH_CONTEXT to strengthen the narrative, each credited to the source given with it. Integrate them naturally throughout; do not dump all data in one section.';
}

/** The research as the drafts' prompts give it to the model, or '' when there is none. */
export function researchContext(research: ResearchData | null): string {
  if (!research || (research.findings.length === 0 && research.statistics.length === 0)) return '';
  let researchBlock = '';
  if (research.statistics.length > 0) {
    researchBlock += 'Key Statistics:\n';
    for (const stat of research.statistics) {
      researchBlock += `- ${stat}\n`;
    }
    researchBlock += '\n';
  }

  if (research.localContext && research.localContext !== 'No location-specific data found.') {
    researchBlock += `Local/Regional Context:\n${research.localContext}\n\n`;
  }

  if (research.recentTrends.length > 0) {
    researchBlock += 'Recent Trends:\n';
    for (const trend of research.recentTrends) {
      researchBlock += `- ${trend}\n`;
    }
    researchBlock += '\n';
  }

  if (research.findings.length > 0) {
    researchBlock += 'Supporting Sources:\n';
    for (const f of research.findings.slice(0, 6)) {
      researchBlock += `- ${f.source}: ${f.summary.slice(0, 150)}${f.url ? ` (${f.url})` : ''}\n`;
    }
  }

  return block('RESEARCH_CONTEXT', researchBlock);
}
