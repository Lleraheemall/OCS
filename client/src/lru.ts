export class LruSet<T> {
  private readonly max: number;
  private readonly set = new Set<T>();

  constructor(max: number) {
    if (!Number.isFinite(max) || max <= 0) throw new Error("LruSet max must be > 0");
    this.max = Math.floor(max);
  }

  has(value: T): boolean {
    return this.set.has(value);
  }

  add(value: T): void {
    if (this.set.has(value)) {
      // refresh
      this.set.delete(value);
      this.set.add(value);
      return;
    }

    this.set.add(value);
    if (this.set.size <= this.max) return;

    const first = this.set.values().next();
    if (!first.done) this.set.delete(first.value);
  }

  clear(): void {
    this.set.clear();
  }
}

