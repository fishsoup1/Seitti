// OpenSilk clean-room XPath segment builder and multi-sample ordinal generalizer.
// Pure deterministic path helpers for the embedded OpenSilk picker.

function buildXPathSegments(tagNames, siblingOrdinals) {
  if (!Array.isArray(tagNames) || !Array.isArray(siblingOrdinals)) {
    return "";
  }
  const len = Math.min(tagNames.length, siblingOrdinals.length);
  const parts = [];
  for (let i = 0; i < len; i += 1) {
    const tag = String(tagNames[i] ?? "").trim();
    if (!tag) continue;
    const ord = siblingOrdinals[i];
    parts.push(typeof ord === "number" && ord > 0 ? `/${tag}[${ord}]` : `/${tag}`);
  }
  return parts.join("");
}

function generalizeSampleXPath(tagPath, ordinalMatrix) {
  if (typeof tagPath !== "string" || !Array.isArray(ordinalMatrix) || ordinalMatrix.length === 0) {
    return "";
  }
  const tags = tagPath.split("/").filter(Boolean);
  const base = ordinalMatrix[0];
  if (!Array.isArray(base) || base.length === 0) {
    return "";
  }
  const merged = base.map((firstVal, col) => {
    for (let row = 1; row < ordinalMatrix.length; row += 1) {
      if (ordinalMatrix[row]?.[col] !== firstVal) {
        return -1;
      }
    }
    return firstVal;
  });
  return buildXPathSegments(tags, merged);
}
