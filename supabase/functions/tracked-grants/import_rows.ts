// Saves the rows of a spreadsheet import, leaving out any the project already has.

import type { adminClient } from "../_shared/auth.ts";
import { sanitiseError } from "../_shared/errors.ts";

export interface NewGrant {
  project_id: string;
  funder_name: string;
  funder_ein: string | null;
  grant_title: string | null;
  amount: number | null;
  deadline: string | null;
  grant_url: string | null;
  [column: string]: unknown;
}

type Identity = Pick<NewGrant, "funder_name" | "grant_title" | "amount" | "deadline" | "grant_url">;

const words = (text: string | null) => (text ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** A web address however it was typed; other text, which an import leaves out, counts as no link. */
const site = (link: string | null) => {
  const bare = (link ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/$/, "");
  return /^[^\s/?#@:]+\.[^\s/?#@.]{2,}([/?#]\S*)?$/.test(bare) ? bare.replace(/^[^/?#]+/, (host) => host.toLowerCase()) : "";
};

/** Two rows with the same key are the same grant. */
export const grantKey = (g: Identity) =>
  JSON.stringify([words(g.funder_name), words(g.grant_title), g.amount === null ? null : Number(g.amount), g.deadline, site(g.grant_url)]);

/**
 * Every key a grant in the project counts under. The site looks deadlines up
 * and changes them, so that includes the one it had, and none. The link may be
 * one that the lookup added, so then it includes no link too.
 */
const keysOf = (g: Identity & { previous_deadline?: string | null; deadline_last_checked?: string | null }) =>
  [g.deadline, g.previous_deadline ?? null, null].flatMap((deadline) =>
    (g.deadline_last_checked ? [g.grant_url, null] : [g.grant_url]).map((grant_url) => grantKey({ ...g, deadline, grant_url }))
  );

const PAGE = 1000;

/** The keys of every grant the project has. */
async function savedKeys(supabase: ReturnType<typeof adminClient>, projectId: string): Promise<Set<string>> {
  const keys = new Set<string>();
  let after = "00000000-0000-0000-0000-000000000000";
  while (true) {
    const { data, error } = await supabase.from("tracked_grants")
      .select("id, funder_name, grant_title, amount, deadline, previous_deadline, grant_url, deadline_last_checked")
      .eq("project_id", projectId).gt("id", after).order("id").limit(PAGE);
    if (error) throw error;
    // deno-lint-ignore no-explicit-any
    for (const grant of data as any[]) keysOf(grant).forEach((key) => keys.add(key));
    if (data.length < PAGE) return keys;
    after = data[data.length - 1].id;
  }
}

export async function importRows(supabase: ReturnType<typeof adminClient>, projectId: string, rows: NewGrant[]) {
  const keys = await savedKeys(supabase, projectId);
  const fresh: { row: number; grant: NewGrant }[] = [];
  rows.forEach((grant, i) => {
    if (keys.has(grantKey(grant))) return;
    keysOf(grant).forEach((key) => keys.add(key));
    fresh.push({ row: i + 1, grant });
  });

  // deno-lint-ignore no-explicit-any
  const imported: any[] = [];
  const errors: { row: number; error: string }[] = [];
  let skipped = rows.length - fresh.length;
  const save = (grants: NewGrant[]) => supabase.from("tracked_grants").insert(grants).select();
  for (let i = 0; i < fresh.length; i += PAGE) {
    const batch = fresh.slice(i, i + PAGE);
    const { data, error } = await save(batch.map((f) => f.grant));
    if (!error) {
      imported.push(...data);
      continue;
    }
    // One bad row refuses the whole batch, so find it
    for (const { row, grant } of batch) {
      const one = await save([grant]);
      if (!one.error) imported.push(...one.data);
      else if (one.error.code === "23505") skipped++; // the project already tracks this EIN
      else errors.push({ row, error: sanitiseError(one.error, "Could not import this row") });
    }
  }
  return { imported, skipped, errors };
}
