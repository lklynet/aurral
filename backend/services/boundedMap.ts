export default class BoundedMap<K, V> extends Map<K, V> {
  declare maxEntries: number;

  constructor(maxEntries = 1000, entries?: Iterable<readonly [K, V]>) {
    super();
    const parsed = Math.floor(Number(maxEntries));
    this.maxEntries = Number.isFinite(parsed) && parsed > 0 ? parsed : 1000;
    if (entries) {
      for (const [key, value] of entries) this.set(key, value);
    }
  }

  set(key: K, value: V) {
    if (this.has(key)) this.delete(key);
    super.set(key, value);
    while (this.size > this.maxEntries) {
      const oldestKey = this.keys().next();
      if (oldestKey.done) break;
      this.delete(oldestKey.value);
    }
    return this;
  }
}
