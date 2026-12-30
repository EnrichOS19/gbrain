/**
 * ENR-18407 Step 2 parity & concurrency tests:
 *  1. `buildEntityCard(..., { includeReferences: true })` reads mention policy
 *     once (not 3x) while returning identical card + reference fields.
 *  2. `assembleTurnContext(mode: 'pack')` preloads privacy + linkable types
 *     once across all standing entities, preserves deterministic input order
 *     under out-of-order async completion on pooled Postgres (`kind: 'postgres'`),
 *     and enforces the exact same private-page / private-fact / private-backlink
 *     visibility fence on both `remote: true` (default) and `includePrivate: true`.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';
import { assembleTurnContext } from '../src/core/context/turn-context.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

let engine: PGLiteEngine;
const config = { engine: 'pglite' } as any;

const put = async (slug: string, content: string) => {
  const res = await dispatchToolCall(engine, 'put_page', { slug, content }, { remote: false, sourceId: 'default', config });
  if (res.isError) {
    throw new Error(`fixture put_page failed for ${slug}: ${JSON.stringify(res)}`);
  }
  return res;
};

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();

  for (const [slug, title] of [
    ['people/alpha', 'Alpha Person'],
    ['people/beta', 'Beta Person'],
    ['people/gamma', 'Gamma Person'],
    ['people/delta', 'Delta Person'],
    ['people/epsilon', 'Epsilon Person'],
  ]) {
    await put(slug, `---\ntitle: ${title}\ntype: person\n---\nPublic bio for ${title}.\n`);
  }
  await put(
    'people/secret-person',
    '---\ntitle: Secret Person\ntype: person\nvisibility: private\n---\nPRIVATE_ONLY_BODY refers to [[people/alpha]].\n',
  );
  await engine.insertFact(
    {
      fact: 'PUBLIC_FACT_ALPHA works on calendar',
      kind: 'fact',
      entity_slug: 'people/alpha',
      source: 'test',
      visibility: 'world',
    },
    { source_id: 'default' },
  );
  await engine.insertFact(
    {
      fact: 'PRIVATE_FACT_ALPHA salary confidential',
      kind: 'fact',
      entity_slug: 'people/alpha',
      source: 'test',
      visibility: 'private',
    },
    { source_id: 'default' },
  );
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

function createSpyEngine(
  base: PGLiteEngine,
  opts: { kind?: 'postgres' | 'pglite'; delayBySlug?: Record<string, number> } = {},
) {
  let autoLinkCalls = 0;
  const proxy = new Proxy(base as unknown as BrainEngine, {
    get(target, prop, receiver) {
      if (prop === 'kind' && opts.kind) return opts.kind;
      if (prop === 'getConfig') {
        return async (key: string) => {
          if (key === 'auto_link') autoLinkCalls++;
          return target.getConfig(key);
        };
      }
      if (prop === 'executeRaw' && opts.delayBySlug) {
        return async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const p0 = params?.[0];
          const delay =
            typeof p0 === 'string' && opts.delayBySlug![p0]
              ? opts.delayBySlug![p0]
              : Array.isArray(p0)
                ? p0.reduce((mx: number, v: unknown) => Math.max(mx, typeof v === 'string' ? (opts.delayBySlug![v] ?? 0) : 0), 0)
                : 0;
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          return target.executeRaw<T>(sql, params);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  return { engine: proxy, getAutoLinkCalls: () => autoLinkCalls };
}

describe('ENR-18407 Step 2 parity, dedup and bounded pack concurrency', () => {
  test('buildEntityCard with includeReferences reads mention policy once, not 3x', async () => {
    const spy = createSpyEngine(engine);
    const res = await buildEntityCard(spy.engine, 'default', 'people/alpha', {
      remote: true,
      includeReferences: true,
    });
    expect(res.found).toBe(true);
    expect(res.card?.entity.slug).toBe('people/alpha');
    expect(res.card?.coverage).toBeDefined();
    expect(spy.getAutoLinkCalls()).toBe(1);
    // Remote caller must never see the private page or private fact.
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('people/secret-person');
    expect(serialized).not.toContain('PRIVATE_ONLY_BODY');
    expect(serialized).not.toContain('PRIVATE_FACT_ALPHA');
    expect(res.card?.active_fact_count).toBe(1);
  });

  test('local caller still sees private page, private backlink and private fact', async () => {
    const res = await buildEntityCard(engine, 'default', 'people/alpha', {
      remote: false,
      includeReferences: true,
    });
    expect(res.found).toBe(true);
    expect(res.card?.active_fact_count).toBe(2);
    expect(res.card?.edges.some((e) => e.slug === 'people/secret-person')).toBe(true);

    const secretCard = await buildEntityCard(engine, 'default', 'people/secret-person', { remote: false });
    expect(secretCard.found).toBe(true);

    const secretRemote = await buildEntityCard(engine, 'default', 'people/secret-person', { remote: true });
    expect(secretRemote.found).toBe(false);
    expect(JSON.stringify(secretRemote)).not.toContain('people/secret-person');
  });

  test('assemblePack on postgres preserves exact entity order under out-of-order completion and preloads policy once', async () => {
    const entities = [
      'people/alpha',
      'people/beta',
      'people/gamma',
      'people/delta',
      'people/epsilon',
      'people/secret-person',
    ];
    // Run sequential PGLite baseline.
    const seqRes = await assembleTurnContext(engine, {
      mode: 'pack',
      sourceId: 'default',
      entities,
      includePrivate: false,
    });

    // Run pooled-Postgres path with earlier entities artificially delayed so
    // later entities finish first.
    const spy = createSpyEngine(engine, {
      kind: 'postgres',
      delayBySlug: { 'people/alpha': 35, 'people/beta': 25, 'people/gamma': 10 },
    });
    const pgRes = await assembleTurnContext(spy.engine, {
      mode: 'pack',
      sourceId: 'default',
      entities,
      includePrivate: false,
    });

    expect(spy.getAutoLinkCalls()).toBe(1);
    expect(pgRes.cards?.map((c) => c.entity.slug)).toEqual([
      'people/alpha',
      'people/beta',
      'people/gamma',
      'people/delta',
      'people/epsilon',
    ]);
    // Word-for-word identical pack output between sequential PGLite and pooled Postgres.
    expect(pgRes).toEqual(seqRes);
    expect(pgRes.text).not.toContain('people/secret-person');
    expect(pgRes.text).not.toContain('PRIVATE_ONLY_BODY');
    expect(pgRes.text).not.toContain('PRIVATE_FACT_ALPHA');
    expect(pgRes.text).toContain('PUBLIC_FACT_ALPHA');

    // includePrivate: true widens cards + facts in lockstep identically on both paths.
    const seqPriv = await assembleTurnContext(engine, {
      mode: 'pack',
      sourceId: 'default',
      entities,
      includePrivate: true,
    });
    const spyPriv = createSpyEngine(engine, { kind: 'postgres' });
    const pgPriv = await assembleTurnContext(spyPriv.engine, {
      mode: 'pack',
      sourceId: 'default',
      entities,
      includePrivate: true,
    });
    expect(pgPriv).toEqual(seqPriv);
    expect(pgPriv.cards?.map((c) => c.entity.slug)).toEqual(entities);
    expect(pgPriv.text).toContain('PRIVATE_FACT_ALPHA');
  });

  test('overlapping mixed-permission concurrent calls never leak private pages, backlinks or facts', async () => {
    const entities = [
      'people/alpha',
      'people/beta',
      'people/gamma',
      'people/secret-person',
    ];
    const spy = createSpyEngine(engine, {
      kind: 'postgres',
      delayBySlug: { 'people/alpha': 15, 'people/secret-person': 10 },
    });

    // Solo baselines on the pooled-postgres code path.
    const soloPublicPack = await assembleTurnContext(spy.engine, {
      mode: 'pack',
      sourceId: 'default',
      entities,
      includePrivate: false,
      sessionId: 'solo-public',
    });
    const soloPrivatePack = await assembleTurnContext(spy.engine, {
      mode: 'pack',
      sourceId: 'default',
      entities,
      includePrivate: true,
      sessionId: 'solo-private',
    });
    const soloPublicCard = await buildEntityCard(spy.engine, 'default', 'people/alpha', {
      remote: true,
      includeReferences: true,
    });
    const soloPrivateCard = await buildEntityCard(spy.engine, 'default', 'people/alpha', {
      remote: false,
      includeReferences: true,
    });

    expect(soloPublicPack.text).not.toContain('PRIVATE_FACT_ALPHA');
    expect(soloPrivatePack.text).toContain('PRIVATE_FACT_ALPHA');
    expect(soloPublicCard.card?.active_fact_count).toBe(1);
    expect(soloPrivateCard.card?.active_fact_count).toBe(2);

    // 10 overlapping concurrent rounds interleaving restricted + private callers.
    for (let round = 0; round < 10; round++) {
      const [pubPack, privPack, pubCard, privCard, pubSecret, privSecret] = await Promise.all([
        assembleTurnContext(spy.engine, {
          mode: 'pack',
          sourceId: 'default',
          entities,
          includePrivate: false,
          sessionId: `mix-pub-${round}`,
        }),
        assembleTurnContext(spy.engine, {
          mode: 'pack',
          sourceId: 'default',
          entities,
          includePrivate: true,
          sessionId: `mix-priv-${round}`,
        }),
        buildEntityCard(spy.engine, 'default', 'people/alpha', {
          remote: true,
          includeReferences: true,
        }),
        buildEntityCard(spy.engine, 'default', 'people/alpha', {
          remote: false,
          includeReferences: true,
        }),
        buildEntityCard(spy.engine, 'default', 'people/secret-person', { remote: true }),
        buildEntityCard(spy.engine, 'default', 'people/secret-person', { remote: false }),
      ]);

      expect(pubPack).toEqual(soloPublicPack);
      expect(privPack).toEqual(soloPrivatePack);
      expect(pubCard).toEqual(soloPublicCard);
      expect(privCard).toEqual(soloPrivateCard);
      expect(pubSecret.found).toBe(false);
      expect(privSecret.found).toBe(true);

      const pubJson = JSON.stringify([pubPack, pubCard, pubSecret]);
      expect(pubJson).not.toContain('people/secret-person');
      expect(pubJson).not.toContain('PRIVATE_ONLY_BODY');
      expect(pubJson).not.toContain('PRIVATE_FACT_ALPHA');
    }
  });
});
