export interface Clock {
  now(): number;
}

export const systemClock: Clock = Object.freeze({
  now: () => Date.now(),
});

export function fixedClock(initialMilliseconds: number): Clock & { advance(milliseconds: number): void } {
  let current = initialMilliseconds;
  return {
    now: () => current,
    advance: (milliseconds: number) => {
      current += milliseconds;
    },
  };
}
