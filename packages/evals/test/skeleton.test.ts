import { describe, expect, it } from 'vitest';
import * as pkg from '../src/index.js';

describe('workspace skeleton', () => {
  it('exports nothing yet (the first real export lands with its owning part)', () => {
    expect(Object.keys(pkg)).toEqual([]);
  });
});
