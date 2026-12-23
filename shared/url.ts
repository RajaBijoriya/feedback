const sensitive = /token|secret|pass|auth|key|session|code|email|credential|signature/i;
export function safeUrl(value: string): string {
  const u = new URL(value);
  if (!['http:', 'https:'].includes(u.protocol))
    throw new Error('Only HTTP and HTTPS websites can be reviewed.');
  u.username = '';
  u.password = '';
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (sensitive.test(k)) u.searchParams.delete(k);
  return u.href;
}
export function pageId(value: string): string {
  const u = new URL(safeUrl(value));
  u.search = '';
  u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  return u.href;
}
export function origin(value: string): string {
  return new URL(safeUrl(value)).origin;
}
export function supported(value?: string): boolean {
  try {
    const u = new URL(value || '');
    return (
      ['http:', 'https:'].includes(u.protocol) &&
      !['chromewebstore.google.com', 'chrome.google.com', 'microsoftedge.microsoft.com'].includes(
        u.hostname,
      )
    );
  } catch {
    return false;
  }
}
export function domainOrigin(value: string): string {
  const u = new URL(value.includes('://') ? value : `https://${value}`);
  return origin(u.href);
}
