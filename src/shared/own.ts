// Lookup of a key in a plain-object table by an untrusted string (a pack id): own properties only, so an id such as
// `constructor`, `__proto__` or `toString` misses instead of reaching `Object.prototype`. Pure; core and content use it.

/** `table[key]` when `key` is the table's own property, else undefined. */
export const ownValue = <T>(table: Readonly<Partial<Record<string, T>>>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;
