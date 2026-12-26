const TAGS = ['article', 'section', 'li', 'tr', 'div'] as const;
const CLASS_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,32}/;
const MAX_CLASS_LENGTH = 33;
const XPATH_PREFIX = '//';
const XPATH_MIDDLE = "[contains(concat(' ', normalize-space(@class), ' '), ' ";
const XPATH_SUFFIX = " ')]";
const MIN_TAG_LENGTH = 2;
const MAX_TAG_LENGTH = 7;
const MIN_CSS_LENGTH = MIN_TAG_LENGTH + 1 + 1;
const MAX_CSS_LENGTH = MAX_TAG_LENGTH + 1 + MAX_CLASS_LENGTH;
const MIN_XPATH_LENGTH = XPATH_PREFIX.length + MIN_TAG_LENGTH + XPATH_MIDDLE.length + 1 + XPATH_SUFFIX.length;
const MAX_XPATH_LENGTH = XPATH_PREFIX.length + MAX_TAG_LENGTH + XPATH_MIDDLE.length + MAX_CLASS_LENGTH + XPATH_SUFFIX.length;

function isClassName(value: string): boolean {
  if (value.length < 1 || value.length > MAX_CLASS_LENGTH) {
    return false;
  }
  const match = CLASS_NAME.exec(value);
  return match !== null && match[0] === value;
}

function buildXPath(tag: string, className: string): string {
  return XPATH_PREFIX + tag + XPATH_MIDDLE + className + XPATH_SUFFIX;
}

export function pickedListXPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < MIN_CSS_LENGTH || value.length > MAX_CSS_LENGTH) {
    return null;
  }

  let tag: string | null = null;
  for (const candidate of TAGS) {
    if (value.startsWith(candidate + '.')) {
      tag = candidate;
      break;
    }
  }
  if (tag === null) {
    return null;
  }

  const className = value.slice(tag.length + 1);
  if (!isClassName(className)) {
    return null;
  }

  return buildXPath(tag, className);
}

export function pickedListCSS(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < MIN_XPATH_LENGTH || value.length > MAX_XPATH_LENGTH) {
    return null;
  }
  if (!value.startsWith(XPATH_PREFIX) || !value.endsWith(XPATH_SUFFIX)) {
    return null;
  }

  for (const tag of TAGS) {
    if (!value.startsWith(tag + XPATH_MIDDLE, XPATH_PREFIX.length)) {
      continue;
    }

    const classStart = XPATH_PREFIX.length + tag.length + XPATH_MIDDLE.length;
    const classEnd = value.length - XPATH_SUFFIX.length;
    if (classEnd < classStart) {
      return null;
    }

    const className = value.slice(classStart, classEnd);
    if (!isClassName(className)) {
      return null;
    }

    const css = tag + '.' + className;
    return pickedListXPath(css) === value ? css : null;
  }

  return null;
}
