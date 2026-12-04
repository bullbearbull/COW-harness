/** The engine's only source of time, so that tests can fix it. */
export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  /** ISO-8601 in UTC with a trailing `Z` (03 §1). */
  iso(): string;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  iso: () => new Date().toISOString(),
};

/** A clock that only moves when told to. */
export class ManualClock implements Clock {
  #now: number;

  constructor(start: string | number) {
    this.#now = typeof start === "number" ? start : Date.parse(start);
  }

  now(): number {
    return this.#now;
  }

  iso(): string {
    return new Date(this.#now).toISOString();
  }

  advance(ms: number): void {
    this.#now += ms;
  }
}
