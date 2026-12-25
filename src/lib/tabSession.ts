// Each tab keeps its own sign-in (sessionStorage), but supabase-js announces a
// sign-in to every open tab. A tab that takes another tab's announcement as its
// own looks signed in while its requests go out anonymously: empty lists, and
// saving fails.

/** Whether the session stored in this tab, as supabase-js wrote it, is this user's. */
export function holdsSessionFor(stored: string | null, userId: string): boolean {
  if (!stored) return false;
  try {
    return JSON.parse(stored)?.user?.id === userId;
  } catch {
    return false;
  }
}
