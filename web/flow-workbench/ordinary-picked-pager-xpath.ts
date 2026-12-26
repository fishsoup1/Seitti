const CSS = /^(a|button)\.([A-Za-z_][A-Za-z0-9_-]{0,32})$/;
const XPATH = /^\/\/(a|button)\[contains\(concat\(' ', normalize-space\(@class\), ' '\), ' ([A-Za-z_][A-Za-z0-9_-]{0,32}) '\)\]$/;

export function pickedPagerXPath(css: unknown): string | null {
  if (typeof css !== "string") return null;
  const m = CSS.exec(css);
  if (!m || m[0] !== css) return null;
  return `//${m[1]}[contains(concat(' ', normalize-space(@class), ' '), ' ${m[2]} ')]`;
}

export function pickedPagerCSS(xpath: unknown): string | null {
  if (typeof xpath !== "string") return null;
  const m = XPATH.exec(xpath);
  if (!m) return null;
  const css = `${m[1]}.${m[2]}`;
  return pickedPagerXPath(css) === xpath ? css : null;
}
