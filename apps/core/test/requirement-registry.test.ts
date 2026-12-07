import { describe, expect, it } from 'vitest';
import {
  REQUIREMENT_REGISTRY,
  registryHandlingOf,
  type RegisteredRequirementCode,
} from '../src/modules/vault/domain/requirement-registry.js';

/** [T6-G3][TC-22 TQ1] the registry is immutable data and fails closed: nothing can add, change or reserve a row at runtime. */
describe('[T6-G3][TC-22 TQ1] requirement registry is frozen and closed', () => {
  it('the map, every row and every `expected` array are frozen', () => {
    expect(Object.isFrozen(REQUIREMENT_REGISTRY)).toBe(true);
    for (const row of Object.values(REQUIREMENT_REGISTRY)) {
      expect(Object.isFrozen(row)).toBe(true);
      if (row.kind === 'GENERAL_VLM') expect(Object.isFrozen(row.expected)).toBe(true);
    }
  });

  it('CONTROL: a write to the frozen map or a row throws (strict mode) and changes nothing', () => {
    const map: Record<string, unknown> = REQUIREMENT_REGISTRY;
    expect(() => {
      map['ZZ_ADDED'] = { kind: 'PASSPORT' };
    }).toThrow(TypeError);
    expect(() => {
      (REQUIREMENT_REGISTRY.PASSPORT as { kind: string }).kind = 'TEXT';
    }).toThrow(TypeError);
    expect(registryHandlingOf('ZZ_ADDED')).toEqual({ kind: 'UNCLASSIFIED', healthLike: false });
    expect(registryHandlingOf('PASSPORT')).toEqual({ kind: 'PASSPORT' });
  });

  it('`ZZ_` is reserved for the unknown-code tests: no registry key starts with it', () => {
    expect(Object.keys(REQUIREMENT_REGISTRY).filter((k) => k.startsWith('ZZ_'))).toEqual([]);
  });

  it('inherited object keys are not codes (constructor, __proto__, toString are UNCLASSIFIED)', () => {
    for (const code of ['constructor', '__proto__', 'toString', 'hasOwnProperty'])
      expect(registryHandlingOf(code).kind, code).toBe('UNCLASSIFIED');
  });

  it('RegisteredRequirementCode is the key set: a typo is a compile error', () => {
    const ok: RegisteredRequirementCode = 'TRANSCRIPT_OF_RECORDS';
    // @ts-expect-error not a registered code
    const bad: RegisteredRequirementCode = 'TRANSCRIPT';
    expect([ok, bad]).toHaveLength(2);
  });
});
