// One in-flight run per key. A caller that arrives while a run for its key is
// still going gets that run's promise instead of starting a second one — so a
// manual "Fetch" click during a scheduled fetch waits for it and receives its
// result, rather than being refused.
export class SingleFlight<K, V> {
  private runs = new Map<K, Promise<V>>();

  has(key: K): boolean {
    return this.runs.has(key);
  }

  run(key: K, task: () => Promise<V>): Promise<V> {
    const existing = this.runs.get(key);
    if (existing) return existing;
    const p = task().finally(() => this.runs.delete(key));
    this.runs.set(key, p);
    return p;
  }
}
