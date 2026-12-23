/**
 * Whether *path* is one Project Workspace uploads *userId*'s reference documents
 * to: `reference-docs/<user>/<grant>/<ms>.<ext>`, with nothing in it to resolve.
 * application_knowledge_base.storage_path is user-writable, so check this, and
 * storage's record of the owner (`owned_grant_uploads`), before the service
 * role touches the file. <ext> is whatever followed the file name's last dot
 * (the whole name if it has none), so it may hold spaces or underscores (no
 * space at the end), but never a dot, slash, backslash, %, ?, # or control character.
 */
export function isReferenceDocPath(path: unknown, userId: string): path is string {
  return typeof path === 'string' &&
    path.startsWith(`reference-docs/${userId}/`) &&
    // deno-lint-ignore no-control-regex
    /^reference-docs\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/\d+\.[^./\\%?#\x00-\x1f\x7f]{1,255}(?<! )$/.test(path);
}
