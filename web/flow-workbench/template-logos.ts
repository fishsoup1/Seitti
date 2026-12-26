// Public Alpha omits third-party favicons with unverified redistribution rights.
export const TEMPLATE_SITE_LOGOS: Record<string, string> = {};
export function templateLogoForSite(site: string | undefined): string | undefined {
  return site ? TEMPLATE_SITE_LOGOS[site] : undefined;
}
