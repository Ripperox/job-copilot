import { describe, it, expect } from 'vitest';
import { SingleFlight } from '../src/single-flight';

// A click on "Fetch" that lands while the scheduler is already fetching for the
// same user must JOIN that run and get its result, not be turned away with 409.
// On Render's free plan this is the common case: waking the service starts a
// scheduled fetch within seconds, and the user's first click lands inside it.

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

describe('SingleFlight', () => {
  it('runs the task once when a second caller arrives mid-run, and both get its result', async () => {
    const flight = new SingleFlight<string, number>();
    const d = deferred<number>();
    let calls = 0;
    const task = () => { calls++; return d.promise; };

    const first = flight.run('user-a', task);
    const second = flight.run('user-a', task);
    d.resolve(42);

    expect(await first).toBe(42);
    expect(await second).toBe(42);
    expect(calls).toBe(1);
  });

  it('reports a key as busy only while its run is in flight', async () => {
    const flight = new SingleFlight<string, number>();
    const d = deferred<number>();
    const run = flight.run('user-a', () => d.promise);

    expect(flight.has('user-a')).toBe(true);
    expect(flight.has('user-b')).toBe(false);
    d.resolve(1);
    await run;
    expect(flight.has('user-a')).toBe(false);
  });

  it('releases the key when the run fails, so the next call starts fresh', async () => {
    const flight = new SingleFlight<string, number>();
    await expect(flight.run('user-a', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(flight.has('user-a')).toBe(false);
    expect(await flight.run('user-a', async () => 7)).toBe(7);
  });

  it('keeps different keys independent', async () => {
    const flight = new SingleFlight<string, string>();
    const a = flight.run('user-a', async () => 'a');
    const b = flight.run('user-b', async () => 'b');
    expect(await a).toBe('a');
    expect(await b).toBe('b');
  });
});
