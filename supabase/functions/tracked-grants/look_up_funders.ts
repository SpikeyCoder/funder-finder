// Looks up what the site doesn't know yet about newly added grants' funders:
// the funder's website, and the grant's deadline from its own page or the funder's.

import type { adminClient } from "../_shared/auth.ts";
import { einDigits } from "../_shared/ein.ts";

interface AddedGrant {
  id: string;
  funder_ein?: string | null;
  funder_name?: string;
  grant_url?: string | null;
  deadline?: string | null;
}

/**
 * The most of each lookup one request starts, since they ask an AI, and refuse
 * more a minute. An import can have hundreds of funders; the others' websites
 * are looked up when someone opens their page.
 */
const MOST = 10;

/** `link` as a web address, or "" for other text, an email say. Some are stored without the https://. */
function webAddress(link: string | null | undefined): string {
  const typed = (link ?? "").trim();
  if (!/^(https?:\/\/)?[^\s/?#@:]+\.[a-z][a-z0-9-]+(:\d+)?([/?#]\S*)?$/i.test(typed)) return "";
  const full = /^https?:/i.test(typed) ? typed : `https://${typed}`;
  return URL.canParse(full) ? full : "";
}

/** Runs after the response is sent, as the person with this `token`. */
export function lookUpFunders(supabase: ReturnType<typeof adminClient>, grants: AddedGrant[], token: string): void {
  const work = lookUp(supabase, grants, token)
    .catch((err) => console.error("[tracked-grants] funder lookups failed:", err));
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
  runtime?.waitUntil?.(work);
}

async function lookUp(supabase: ReturnType<typeof adminClient>, grants: AddedGrant[], token: string) {
  const einOf = (grant: AddedGrant) => einDigits(grant.funder_ein ?? "")?.padStart(9, "0");
  const eins = [...new Set(grants.map(einOf))].filter((ein) => ein !== undefined);
  if (!eins.length) return;
  const { data, error } = await supabase
    .from("funders")
    .select("foundation_ein, apply_url, discovered_apply_url, programs_url, website, website_last_checked")
    .in("foundation_ein", eins);
  if (error) throw error;
  // deno-lint-ignore no-explicit-any
  const funders = data as any[];
  const funderPages = new Map<string, string>(funders.map((f) =>
    [f.foundation_ein, [f.apply_url, f.discovered_apply_url, f.programs_url, f.website].map(webAddress).find(Boolean) ?? ""]
  ));
  const pageOf = (grant: AddedGrant) => webAddress(grant.grant_url) || funderPages.get(einOf(grant)!) || "";
  // A page is read once, for all of a funder's grants it is about
  const undated = Map.groupBy(
    grants.filter((g) => !g.deadline && einOf(g) && pageOf(g)),
    (g) => `${einOf(g)} ${pageOf(g)}`,
  );

  const ask = async (name: string, body: unknown) => {
    const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${name} [${res.status}]: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  };

  const findDeadline = async (its: AddedGrant[]) => {
    const page = pageOf(its[0]);
    const found = await ask("fetch-grant-deadline", { url: page, funder_name: its[0].funder_name });
    if (found.deadline) await Promise.all(its.map((grant) => saveDeadline(grant, page, found)));
  };

  // deno-lint-ignore no-explicit-any
  const saveDeadline = async (grant: AddedGrant, page: string, found: any) => {
    // One it isn't sure of is left for the person: with the page's address
    // saved, Auto-fill shows it and asks. A date typed meanwhile stays.
    const { error } = await supabase
      .from("tracked_grants")
      .update({
        grant_url: webAddress(grant.grant_url) || grant.grant_url || page,
        ...(found.sure ? { deadline: found.deadline, deadline_source: "auto-scraped" } : {}),
        deadline_confidence: found.confidence,
        deadline_last_checked: new Date().toISOString(),
      })
      .eq("id", grant.id)
      .is("deadline", null);
    if (error) throw error;
  };

  const results = await Promise.allSettled([
    ...funders.filter((f) => !f.website && !f.website_last_checked).slice(0, MOST)
      .map((f) => ask("lookup-funder-website", { funder_ein: f.foundation_ein })),
    ...[...undated.values()].slice(0, MOST).map(findDeadline),
  ]);
  for (const result of results) {
    if (result.status === "rejected") console.error("[tracked-grants] lookup failed:", result.reason);
  }
}
