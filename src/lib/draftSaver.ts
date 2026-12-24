export type SaveState = 'saving' | 'saved' | 'failed';

/**
 * Saves edits to grants' drafts: once the typing pauses, or at once with `flush`. One save runs at a
 * time, so an older text never lands on a newer one, and a text that didn't save stays to be tried again.
 */
export function draftSaver(
  write: (grantId: string, text: string) => Promise<void>,
  onState: (grantId: string, state: SaveState) => void,
  pause = 800,
) {
  const unsaved = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();

  const flush = () => {
    clearTimeout(timer);
    running = running.then(async () => {
      for (const [grantId, text] of [...unsaved]) {
        try {
          await write(grantId, text);
          // Typed over while it was being saved: the newer text is still to save
          if (unsaved.get(grantId) !== text) continue;
          unsaved.delete(grantId);
          onState(grantId, 'saved');
        } catch (err) {
          console.error('Error saving draft:', err);
          onState(grantId, 'failed');
        }
      }
    });
    return running;
  };

  return {
    edit(grantId: string, text: string) {
      unsaved.set(grantId, text);
      onState(grantId, 'saving');
      clearTimeout(timer);
      timer = setTimeout(flush, pause);
    },
    flush,
    /** Drops what is unsaved for the grant: a new draft has taken its place. */
    discard: (grantId: string) => { unsaved.delete(grantId); },
    /** The grant's text that hasn't saved yet, if any. */
    unsavedText: (grantId: string) => unsaved.get(grantId),
    hasUnsaved: () => unsaved.size > 0,
  };
}
