/** Allow a browser write without comparing Origin to the internal host.
 * Published hosting rewrites Host, so that comparison would refuse the app's own pages.
 */
export function allowsWrite(headers: { get(name: string): string | null }): boolean {
  const site = headers.get("sec-fetch-site");
  if (site === "same-origin" || site === "none") return true;
  if (site) return false;
  const origin = headers.get("origin");
  return Boolean(origin && origin !== "null");
}
