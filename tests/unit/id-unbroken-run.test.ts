import { describe, expect, it } from 'vitest';
import { unbrokenRun } from '@scaleinsyght/profiler';

// Decision 80 (K30): only whether an identifier's distinct values are every whole number from smallest to largest.
describe('unbroken run of whole numbers', () => {
  it('is true for 1..n in any order, with repeats, and for a run not starting at 1', () => {
    expect(unbrokenRun(['3', '1', '2', '2'])).toBe(true);
    expect(unbrokenRun(['1001', '1002', '1003'])).toBe(true);
  });
  it('is false with a gap, a non-number, or no values', () => {
    expect(unbrokenRun(['1', '2', '4'])).toBe(false);
    expect(unbrokenRun(['E00001', 'E00002'])).toBe(false);
    expect(unbrokenRun(['1.5', '2.5'])).toBe(false);
    expect(unbrokenRun([])).toBe(false);
  });
  it('handles numbers beyond 2^53 exactly', () => {
    expect(unbrokenRun(['9007199254740993', '9007199254740994'])).toBe(true);
    expect(unbrokenRun(['9007199254740993', '9007199254740995'])).toBe(false);
  });
});
