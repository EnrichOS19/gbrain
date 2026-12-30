import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  resolveIdleTimeoutSeconds,
  _resetIdleTimeoutWarningForTests,
} from '../src/core/db.ts';

const ROOT = join(import.meta.dir, '..');

describe('resolveIdleTimeoutSeconds (ENR-18407 Step 1)', () => {
  test('defaults to 20s when unset or empty', () => {
    expect(resolveIdleTimeoutSeconds({})).toBe(20);
    expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '' })).toBe(20);
  });

  test('accepts valid non-negative integers including 0 (disable idle close) up to 86400s', () => {
    expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '300' })).toBe(300);
    expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '0' })).toBe(0);
    expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '600' })).toBe(600);
    expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '86400' })).toBe(86400);
    expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: ' 300 ' })).toBe(300);
  });

  test('warns once and falls back to 20s on invalid, whitespace-only, or oversized values', () => {
    _resetIdleTimeoutWarningForTests();
    const writes: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: string) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '-5' })).toBe(20);
      expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '12.5' })).toBe(20);
      expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: 'abc' })).toBe(20);
      expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '   ' })).toBe(20);
      expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '\t\n' })).toBe(20);
      expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '86401' })).toBe(20);
      expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '2592000' })).toBe(20);
      expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '2147484' })).toBe(20);
    } finally {
      process.stderr.write = origWrite;
    }
    expect(writes.length).toBe(1);
    expect(writes[0]).toContain('GBRAIN_POOL_IDLE_TIMEOUT_S');
  });

  test('wires resolveIdleTimeoutSeconds into all four postgres() pool sites', () => {
    const dbSrc = readFileSync(join(ROOT, 'src/core/db.ts'), 'utf8');
    const pgSrc = readFileSync(join(ROOT, 'src/core/postgres-engine.ts'), 'utf8');
    const cmSrc = readFileSync(join(ROOT, 'src/core/connection-manager.ts'), 'utf8');
    expect(dbSrc).toContain('idle_timeout: resolveIdleTimeoutSeconds()');
    expect(pgSrc).toContain('idle_timeout: db.resolveIdleTimeoutSeconds()');
    expect(cmSrc.match(/idle_timeout:\s*resolveIdleTimeoutSeconds\(\)/g)?.length).toBe(2);
    expect(dbSrc).not.toMatch(/idle_timeout:\s*20\b/);
    expect(pgSrc).not.toMatch(/idle_timeout:\s*20\b/);
    expect(cmSrc).not.toMatch(/idle_timeout:\s*20\b/);
  });
});
