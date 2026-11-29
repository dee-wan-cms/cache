const MAX_DEPTH = 24;
const MAX_NODES = 10_000;
const INDEX_KEY = /^(0|[1-9]\d*)$/;

type Budget = { remaining: number; bytes: number };

function isPlainContainer(part: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(part);
  return Array.isArray(part) || prototype === Object.prototype;
}

function hasPlainDescriptors(part: object, properties: PropertyDescriptorMap): boolean {
  const isArray = Array.isArray(part);
  const entries = Object.entries(properties);
  const dataOnly = entries.every(
    ([key, descriptor]) => (isArray && key === 'length') || (descriptor.enumerable && 'value' in descriptor),
  );
  if (!dataOnly) return false;
  return !isArray || Object.keys(properties).every((key) => key === 'length' || INDEX_KEY.test(key));
}

function isContainerAcceptable(part: object, budget: Budget): boolean {
  if (!isPlainContainer(part)) return false;
  if (Object.getOwnPropertySymbols(part).length > 0) return false;
  return !Array.isArray(part) || part.length <= budget.remaining;
}

export function boundedValue(value: unknown, maxBytes: number, identity: boolean): boolean {
  const budget: Budget = { remaining: MAX_NODES, bytes: maxBytes };
  const seen = new Set<object>();
  const count = (text: string): boolean => {
    if (text.length > budget.bytes) return false;
    budget.bytes -= new TextEncoder().encode(text).byteLength;
    return budget.bytes >= 0;
  };
  const checkScalar = (part: unknown, objectValue: boolean): boolean | undefined => {
    if (part === undefined) return identity || !objectValue;
    if (part === null || typeof part === 'boolean') return true;
    if (typeof part === 'string') return count(part);
    if (typeof part === 'number') return !Object.is(part, -0);
    if (typeof part === 'bigint') return count(part.toString());
    return undefined;
  };
  const check = (part: unknown, depth: number, objectValue: boolean): boolean => {
    if (--budget.remaining < 0 || depth > MAX_DEPTH) return false;
    const scalar = checkScalar(part, objectValue);
    if (scalar !== undefined) return scalar;
    if (typeof part !== 'object' || part === null || seen.has(part)) return false;
    if (part instanceof Date) return Number.isFinite(part.getTime());
    if (part instanceof Uint8Array) {
      budget.bytes -= part.byteLength * 2;
      return budget.bytes >= 0;
    }
    return checkObject(part, depth);
  };
  const checkChildren = (part: object, properties: PropertyDescriptorMap, depth: number): boolean =>
    Array.isArray(part)
      ? Array.from({ length: part.length }, (_, index) => Object.hasOwn(part, index) && check(part[index], depth + 1, false)).every(Boolean)
      : Object.entries(properties).every(([key, descriptor]) => count(key) && check(descriptor.value, depth + 1, true));
  const checkObject = (part: object, depth: number): boolean => {
    if (!isContainerAcceptable(part, budget)) return false;
    const properties = Object.getOwnPropertyDescriptors(part);
    if (!hasPlainDescriptors(part, properties)) return false;
    seen.add(part);
    const valid = checkChildren(part, properties, depth);
    seen.delete(part);
    return valid;
  };
  try { return check(value, 0, false); } catch { return false; }
}
