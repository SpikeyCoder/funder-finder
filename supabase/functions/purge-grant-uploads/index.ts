/**
 * purge-grant-uploads — Supabase Edge Function (scheduled)
 *
 * Every hour (pg_cron → invoke_purge_grant_uploads(), see migration
 * 20261224000000) deletes the AI Grant Writer uploads that
 * public.expired_grant_uploads() lists: the ones over a day old that the page
 * didn't delete itself.
 *
 * Requires CRON_SECRET and fails closed; deploy with --no-verify-jwt (pg_net
 * sends no JWT), like monitor-sweep.
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { cronAuthorized } from "../_shared/cron_auth.ts";
import { restConfigured, restJson } from "../_shared/rest.ts";

// Any more wait for the next hour.
const MAX_FILES = 1000;
const BATCH_SIZE = 100;

/** Names of the uploads to delete, oldest first. */
async function listExpired(): Promise<string[]> {
  const rows = await restJson<Array<{ name: string }>>("rpc/expired_grant_uploads", {
    method: "POST",
    body: JSON.stringify({ p_limit: MAX_FILES }),
  });
  return rows.map((row) => row.name);
}

/** Deletes files through the Storage API; returns the names it deleted. */
async function removeUploads(names: string[]): Promise<string[]> {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/storage/v1/object/grant-uploads`, {
    method: "DELETE",
    signal: AbortSignal.timeout(20_000),
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prefixes: names }),
  });
  if (!res.ok) throw new Error(`Storage delete ${res.status}: ${await res.text()}`);
  return (await res.json() as Array<{ name: string }>).map((file) => file.name);
}

/** Deletes the expired uploads; a batch that fails doesn't stop the others. */
export async function purge(
  list: () => Promise<string[]> = listExpired,
  remove: (names: string[]) => Promise<string[]> = removeUploads,
): Promise<{ deleted: number; left: string[] }> {
  const names = await list();
  const removed = new Set<string>();
  for (let i = 0; i < names.length; i += BATCH_SIZE) {
    try {
      for (const name of await remove(names.slice(i, i + BATCH_SIZE))) removed.add(name);
    } catch (err) {
      console.error("purge-grant-uploads: a batch failed:", err);
    }
  }
  const left = names.filter((name) => !removed.has(name));
  return { deleted: names.length - left.length, left };
}

if (import.meta.main) {
  Deno.serve(async (req: Request) => {
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    if (req.method !== "POST") return json(405, { error: "Method not allowed" });
    if (!cronAuthorized(req, Deno.env.get("CRON_SECRET") || "")) return json(401, { error: "Unauthorized" });
    if (!restConfigured()) return json(500, { error: "Server config missing" });

    try {
      const { deleted, left } = await purge();
      if (deleted > 0) console.log(`purge-grant-uploads: deleted ${deleted} file(s)`);
      if (left.length > 0) {
        console.error(`purge-grant-uploads: ${left.length} file(s) not deleted, starting with`, left.slice(0, 10));
      }
      return json(left.length > 0 ? 500 : 200, { deleted, left: left.length });
    } catch (err) {
      console.error("purge-grant-uploads failed:", err);
      return json(500, { error: "Purge failed" });
    }
  });
}
