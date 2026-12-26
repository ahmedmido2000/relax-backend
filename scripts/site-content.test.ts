/**
 * Site content: a known key that was never saved answers its empty default (200), only unknown keys are 404.
 * No database, no network.   npx tsx scripts/site-content.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { SiteService } from '../src/site/site.service.js';
import { CONTENT_KEYS } from '../src/site/dto/site.dto.js';

const rows = new Map<string, unknown>();
const prisma = { siteContent: { findUnique: async ({ where }: { where: { key: string } }) => rows.get(where.key) ?? null } };
const service = new SiteService(prisma as never, {} as never, {} as never, {} as never);

const empty = await service.getContent('business');
assert.deepEqual(empty, {
  key: 'business', bodyEn: null, updatedAt: null,
  bodyAr: { legalNameAr: '', legalNameEn: '', crNumber: '', vatNumber: '', nationalAddressAr: '', nationalAddressEn: '' },
});
assert.deepEqual((await service.getContent('banners')).bodyAr, { items: [] });
for (const key of CONTENT_KEYS) assert.equal((await service.getContent(key)).updatedAt, null, key);
console.log('  ok  every known key answers its empty default');

const saved = new Date('2026-12-01T00:00:00Z');
rows.set('contact', { key: 'contact', bodyAr: { phone: '920000000' }, bodyEn: null, updatedAt: saved });
const contact = await service.getContent('contact');
assert.deepEqual([contact.bodyAr.phone, contact.updatedAt], ['920000000', saved.toISOString()]);
await assert.rejects(service.getContent('nope'), (e: { getStatus?: () => number }) => e.getStatus?.() === 404);
console.log('  ok  saved content is returned as is; an unknown key is 404');
