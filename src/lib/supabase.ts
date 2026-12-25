import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL } from './supabaseProject';
import { safeSession } from './safeStorage';
import { holdsSessionFor } from './tabSession';

// Custom domain used only for OAuth branding (browser redirects).
// API calls still go through the default Supabase domain for reliability.
export const SUPABASE_CUSTOM_DOMAIN = 'https://auth.fundermatch.org';
// This is the public anon key — safe to expose in browser code
export const SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRndG90anZkdWJoanh6eWJtZGV4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzIwNTA5NTQsImV4cCI6MjA4NzYyNjk1NH0.Wehk_mEUN0G7qzvYKlKbajL1tJqgFqu1joR1DG0M8cs';

// Pinned to the project ref so it stays consistent regardless of whether the
// client URL is the Supabase default or a custom domain.
const SESSION_KEY = 'sb-tgtotjvdubhjxzybmdex-auth-token';

/** Whether this tab itself is signed in as the user (see lib/tabSession.ts). */
export const tabIsSignedInAs = (userId: string) => holdsSessionFor(safeSession.getItem(SESSION_KEY), userId);

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    // Use sessionStorage so the session is cleared when the browser is closed.
    // Users must log in again each new browser session — localStorage is NOT used.
    // safeSession never throws when the browser denies storage access
    // (Trello prnL3oCE); it falls back to memory for that page view.
    storage: safeSession,
    storageKey: SESSION_KEY,
    // Still persist within the same browser session (across page reloads / navigation)
    persistSession: true,
    // Automatically refresh tokens before they expire
    autoRefreshToken: true,
    // Detect the OAuth redirect and handle it automatically
    detectSessionInUrl: true,
  },
});

interface EdgeFunctionHeaderOptions {
  useAnonOnly?: boolean;
}

export async function getEdgeFunctionHeaders(
  contentType = 'application/json',
  options: EdgeFunctionHeaderOptions = {},
): Promise<Record<string, string>> {
  const { useAnonOnly = false } = options;
  let accessToken = SUPABASE_ANON_KEY;

  if (!useAnonOnly) {
    const { data } = await supabase.auth.getSession();
    accessToken = data.session?.access_token || SUPABASE_ANON_KEY;
  }

  // The Supabase API gateway requires the `apikey` header to route requests
  // to the edge function — without it the gateway rejects the request and
  // the browser surfaces an opaque `TypeError: Failed to fetch`.
  // Every edge function in this repo lists `apikey` in
  // `Access-Control-Allow-Headers`, so the CORS preflight passes.
  // (The original "Failed to fetch" that prompted dropping this header was
  // actually a function-side timeout, not a CORS rejection.)
  return {
    'Content-Type': contentType,
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${accessToken}`,
  };
}

/**
 * Headers for Supabase PostgREST (`/rest/v1/...`) calls.
 * PostgREST also requires `apikey`; this helper exists so callers don't
 * have to know which gateway they're hitting.
 */
export async function getRestApiHeaders(
  contentType = 'application/json',
  options: EdgeFunctionHeaderOptions = {},
): Promise<Record<string, string>> {
  const { useAnonOnly = false } = options;
  let accessToken = SUPABASE_ANON_KEY;

  if (!useAnonOnly) {
    const { data } = await supabase.auth.getSession();
    accessToken = data.session?.access_token || SUPABASE_ANON_KEY;
  }

  return {
    'Content-Type': contentType,
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${accessToken}`,
  };
}
