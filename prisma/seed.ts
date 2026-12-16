/**
 * Idempotent seed (safe to re-run). Data copied from the frontend mock `src/data/cities.ts`,
 * keeping the same ids so not-yet-migrated mock data (bookings, staff) still matches.
 * The first admin comes from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD in .env (never hard-coded).
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import argon2 from 'argon2';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '../src/generated/prisma/client.js';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });

const cities = [
  { id: 'city-riyadh', nameAr: 'الرياض', nameEn: 'Riyadh', deliveryFee: 0, sortOrder: 1,
    neighborhoods: ['النرجس', 'الملقا', 'حطين', 'الياسمين', 'العليا', 'السفارات', 'قرطبة'] },
  { id: 'city-jeddah', nameAr: 'جدة', nameEn: 'Jeddah', deliveryFee: 0, sortOrder: 2,
    neighborhoods: ['الشاطئ', 'أبحر', 'الروضة', 'الحمراء', 'المحمدية', 'السلامة'] },
  { id: 'city-dammam', nameAr: 'الدمام', nameEn: 'Dammam', deliveryFee: 25, sortOrder: 3,
    neighborhoods: ['الشاطئ الغربي', 'الفيصلية', 'الخبر الشمالية', 'العقربية', 'الحزام الذهبي'] },
  { id: 'city-makkah', nameAr: 'مكة المكرمة', nameEn: 'Makkah', deliveryFee: 30, sortOrder: 4,
    neighborhoods: ['الشوقية', 'العزيزية', 'النسيم', 'بطحاء قريش', 'العوالي'] },
];

const branches = [
  { id: 'branch-riyadh', cityId: 'city-riyadh', nameAr: 'الرياض', nameEn: 'Riyadh', phone: '+966112345678',
    addressAr: 'طريق أنس بن مالك، حي الملقا، الرياض', workingHoursSummaryAr: 'السبت - الخميس: 9:00 ص - 11:00 م' },
  { id: 'branch-dammam', cityId: 'city-dammam', nameAr: 'الدمام والخبر', nameEn: 'Dammam & Khobar', phone: '+966135711706',
    addressAr: 'طريق الملك فيصل، حي الشاطئ، الخبر', workingHoursSummaryAr: 'السبت - الجمعة: 10:00 ص - 11:00 م' },
  { id: 'branch-jeddah', cityId: 'city-jeddah', nameAr: 'جدة', nameEn: 'Jeddah', phone: '+966126654433',
    addressAr: 'شارع الأمير سلطان، حي الروضة، جدة', workingHoursSummaryAr: 'السبت - الخميس: 10:00 ص - 11:00 م' },
  { id: 'branch-makkah', cityId: 'city-makkah', nameAr: 'مكة المكرمة', nameEn: 'Makkah', phone: '+966125543322',
    addressAr: 'شارع عبدالله بن العباس، حي الشوقية، مكة', workingHoursSummaryAr: 'الأحد - الجمعة: 1:00 م - 11:00 م' },
];

async function main(): Promise<void> {
  for (const { neighborhoods, ...city } of cities) {
    await prisma.city.upsert({ where: { id: city.id }, update: {}, create: city });
    for (const [i, nameAr] of neighborhoods.entries()) {
      await prisma.neighborhood.upsert({
        where: { cityId_nameAr: { cityId: city.id, nameAr } },
        update: {},
        create: { cityId: city.id, nameAr, sortOrder: i },
      });
    }
  }
  for (const branch of branches) {
    await prisma.branch.upsert({ where: { id: branch.id }, update: {}, create: branch });
  }

  await seedServices();
  await seedPackages();
  await seedSiteContent();

  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (email && password) {
    const existing = await prisma.user.findUnique({ where: { email } });
    if (!existing) {
      await prisma.user.create({
        data: { email, name: process.env.SEED_ADMIN_NAME?.trim() || 'مدير النظام', role: 'ADMIN', passwordHash: await argon2.hash(password) },
      });
      console.log(`[seed] created admin ${email}`);
    }
  } else {
    console.log('[seed] SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD not set; no admin created');
  }
  console.log(`[seed] cities=${await prisma.city.count()} branches=${await prisma.branch.count()} users=${await prisma.user.count()}`);
}

// ───────────── W1: services catalog ─────────────
// Exported verbatim from frontend `src/data/services.ts` (same ids, prices, durations, Arabic text, order).

interface MockService {
  id: string;
  slug: string;
  nameAr: string;
  nameEn: string;
  category: string;
  price: number;
  originalPrice?: number;
  durationMinutes: number;
  shortDescription: string;
  description: string;
  benefits: string[];
  includes: string[];
  popular: boolean;
  active: boolean;
  rating: number;
  reviewsCount: number;
  accentColor: string;
  addons: { id: string; nameAr: string; price: number; durationMinutes: number; descriptionAr: string }[];
}

/** Mock category text -> deterministic slug (id = `cat-<slug>`), in order of first appearance in the mock. */
const serviceCategories = [
  { slug: 'royal-bath', nameAr: 'الحمام الملكي', nameEn: 'Royal Bath' },
  { slug: 'therapeutic-massage', nameAr: 'المساج العلاجي', nameEn: 'Therapeutic Massage' },
  { slug: 'maternity-care', nameAr: 'رعاية الأمومة', nameEn: 'Maternity Care' },
  { slug: 'skin-care', nameAr: 'العناية بالبشرة', nameEn: 'Skin Care' },
  { slug: 'aromatherapy', nameAr: 'العلاج العطري', nameEn: 'Aromatherapy' },
];

async function seedServices(): Promise<void> {
  const mock = JSON.parse(
    readFileSync(fileURLToPath(new URL('./seed-data/services.json', import.meta.url)), 'utf8'),
  ) as MockService[];

  const categoryIdByName = new Map<string, string>();
  for (const [i, c] of serviceCategories.entries()) {
    const id = `cat-${c.slug}`;
    categoryIdByName.set(c.nameAr, id);
    await prisma.serviceCategory.upsert({ where: { id }, update: {}, create: { id, ...c, sortOrder: i + 1 } });
  }

  for (const [i, s] of mock.entries()) {
    const categoryId = categoryIdByName.get(s.category);
    if (!categoryId) throw new Error(`Unknown mock category "${s.category}" for ${s.id}`);
    await prisma.service.upsert({
      where: { id: s.id },
      update: {},
      create: {
        id: s.id,
        slug: s.slug,
        categoryId,
        nameAr: s.nameAr,
        nameEn: s.nameEn || null,
        shortDescriptionAr: s.shortDescription,
        descriptionAr: s.description,
        price: s.price,
        originalPrice: s.originalPrice ?? null,
        durationMinutes: s.durationMinutes,
        popular: s.popular,
        active: s.active,
        rating: s.rating,
        reviewsCount: s.reviewsCount,
        accentColor: s.accentColor,
        sortOrder: i + 1,
      },
    });
    for (const [j, a] of s.addons.entries()) {
      await prisma.serviceAddon.upsert({
        where: { id: a.id },
        update: {},
        create: {
          id: a.id,
          serviceId: s.id,
          nameAr: a.nameAr,
          descriptionAr: a.descriptionAr,
          price: a.price,
          durationMinutes: a.durationMinutes,
          sortOrder: j + 1,
        },
      });
    }
    const highlights = [
      ...s.benefits.map((textAr, j) => ({ kind: 'BENEFIT' as const, textAr, j })),
      ...s.includes.map((textAr, j) => ({ kind: 'INCLUDE' as const, textAr, j })),
    ];
    for (const h of highlights) {
      const id = `${s.id}-${h.kind.toLowerCase()}-${h.j + 1}`;
      await prisma.serviceHighlight.upsert({
        where: { id },
        update: {},
        create: { id, serviceId: s.id, kind: h.kind, textAr: h.textAr, sortOrder: h.j + 1 },
      });
    }
  }
  console.log(
    `[seed] service_categories=${await prisma.serviceCategory.count()} services=${await prisma.service.count()} ` +
      `addons=${await prisma.serviceAddon.count()} highlights=${await prisma.serviceHighlight.count()}`,
  );
}

// ───────────── W1 S5: packages ─────────────
// Exported verbatim from frontend `src/data/packages.ts` (same ids, slugs, prices, durations, Arabic text, order).
// Not stored: `savings` (derived from originalPrice - price) and `serviceNames` (always read from current services).

interface MockPackage {
  id: string;
  slug: string;
  nameAr: string;
  nameEn: string;
  price: number;
  originalPrice?: number;
  durationMinutes: number;
  serviceIds: string[];
  description: string;
  badgeText?: string;
  active: boolean;
  featured: boolean;
}

async function seedPackages(): Promise<void> {
  const mock = JSON.parse(
    readFileSync(fileURLToPath(new URL('./seed-data/packages.json', import.meta.url)), 'utf8'),
  ) as MockPackage[];

  for (const [i, p] of mock.entries()) {
    await prisma.servicePackage.upsert({
      where: { id: p.id },
      update: {},
      create: {
        id: p.id,
        slug: p.slug,
        nameAr: p.nameAr,
        nameEn: p.nameEn || null,
        descriptionAr: p.description,
        badgeAr: p.badgeText || null,
        price: p.price,
        originalPrice: p.originalPrice ?? null,
        durationMinutes: p.durationMinutes,
        featured: p.featured,
        active: p.active,
        sortOrder: i + 1,
      },
    });
    for (const [j, serviceId] of p.serviceIds.entries()) {
      await prisma.servicePackageItem.upsert({
        where: { packageId_serviceId: { packageId: p.id, serviceId } },
        update: {},
        create: { id: `${p.id}-item-${j + 1}`, packageId: p.id, serviceId, sortOrder: j + 1 },
      });
    }
  }
  console.log(
    `[seed] service_packages=${await prisma.servicePackage.count()} package_items=${await prisma.servicePackageItem.count()}`,
  );

  // Demo specialists (made-up names and phones) are for development only: a production seed skips them unless
  // SEED_DEMO_STAFF=true; real staff are added from the dashboard.
  if (process.env.NODE_ENV !== 'production' || process.env.SEED_DEMO_STAFF === 'true') await seedStaff();
  else console.log('[seed] production: demo staff skipped (set SEED_DEMO_STAFF=true to include them)');
}

// ───────────── W2: staff profiles ─────────────
// Same ids as the frontend mock (`src/data/users.ts` SEED_STAFF) so mock bookings referencing `staff-*` stay valid.
// Profiles only: no login accounts (an admin creates them with a temporary password) and no schedules.
// Every branch has at least one specialist who performs all services of each package (a package is one visit by one
// specialist), so every package can be booked in every branch.
const SEED_STAFF = [
  { id: 'staff-mariam', nameAr: 'مريم صالح', phone: '+966551112233', email: 'mariam.saleh@relax.sa', branchId: 'branch-riyadh',
    specialtyAr: 'الحمام المغربي الملكي والفيشل', bioAr: 'خبرة 8 سنوات في طقوس الحمام المغربي الملكي وعلاجات البشرة الطبيعية.',
    commissionRate: 30, active: true, serviceIds: ['srv-1', 'srv-5', 'srv-8', 'srv-6'] },
  { id: 'staff-fatima', nameAr: 'فاطمة بناني', phone: '+966552223344', email: 'fatima.bannani@relax.sa', branchId: 'branch-riyadh',
    specialtyAr: 'المساج السويدي والأنسجة العميقة', bioAr: 'أخصائية علاج طبيعي واسترخاء عضلي معتمدة بتقنيات أوروبية وشرقية.',
    commissionRate: 30, active: true, serviceIds: ['srv-2', 'srv-3', 'srv-6', 'srv-8', 'srv-5', 'srv-1'] },
  { id: 'staff-noura', nameAr: 'نورة العتيبي', phone: '+966553334455', email: 'noura.otaibi@relax.sa', branchId: 'branch-dammam',
    specialtyAr: 'مساج الحوامل والأحجار البركانية', bioAr: 'متخصصة في رعاية الحوامل وما بعد الولادة وجلسات التوازن الحراري.',
    commissionRate: 28, active: true, serviceIds: ['srv-4', 'srv-6', 'srv-7', 'srv-1', 'srv-5', 'srv-2', 'srv-8'] },
  { id: 'staff-amal', nameAr: 'أمل الشهري', phone: '+966554445566', email: 'amal.shahri@relax.sa', branchId: 'branch-jeddah',
    specialtyAr: 'فيشل الكولاجين والمساج الاسترخائي', bioAr: 'خبيرة عناية بالبشرة وتقنيات تجديد الكولاجين والزيوت العطرية.',
    commissionRate: 28, active: true, serviceIds: ['srv-2', 'srv-5', 'srv-8', 'srv-1', 'srv-6'] },
  { id: 'staff-reem', nameAr: 'ريم الزهراني', phone: '+966555556677', email: 'reem.zahrani@relax.sa', branchId: 'branch-makkah',
    specialtyAr: 'الحمام المغربي والأنسجة العميقة', bioAr: 'ممارسة متمرسة في جلسات الاستشفاء العضلي بعد اليوم الطويل.',
    commissionRate: 26, active: true, serviceIds: ['srv-1', 'srv-3', 'srv-6', 'srv-5', 'srv-2', 'srv-8'] },
  { id: 'staff-haifa', nameAr: 'هيفاء الشمري', phone: '+966557788991', email: 'haifa.shammari@relax.sa', branchId: null,
    specialtyAr: 'المساج الاسترخائي والعناية بالبشرة', bioAr: 'أخصائية منضمة حديثاً بانتظار إكمال إعداد التطبيق وإسناد الفرع والخدمات.',
    commissionRate: 25, active: false, serviceIds: [] as string[] },
];

/** Create-only (existing rows are never changed), like the rest of the seed. */
async function seedStaff(): Promise<void> {
  for (const { serviceIds, ...s } of SEED_STAFF) {
    await prisma.staff.upsert({
      where: { id: s.id },
      update: {},
      create: { ...s, deactivatedAt: s.active ? null : new Date('2026-11-01T00:00:00Z') },
    });
    for (const serviceId of serviceIds) {
      await prisma.staffService.upsert({
        where: { staffId_serviceId: { staffId: s.id, serviceId } },
        update: {},
        create: { staffId: s.id, serviceId },
      });
    }
  }
  console.log(`[seed] staff=${await prisma.staff.count()} staff_services=${await prisma.staffService.count()}`);
}

// ───────────── Site: storefront groups + editable content ─────────────

/** Storefront groups for the seeded categories (only fills empty values, never overrides admin edits). */
const CATEGORY_GROUPS: Record<string, string> = {
  'therapeutic-massage': 'massage',
  'maternity-care': 'massage',
  aromatherapy: 'massage',
  'royal-bath': 'moroccan-bath',
  'skin-care': 'skin-care',
};

async function seedSiteContent(): Promise<void> {
  for (const [slug, groupKey] of Object.entries(CATEGORY_GROUPS)) {
    await prisma.serviceCategory.updateMany({ where: { slug, groupKey: null }, data: { groupKey } });
  }
  // FAQ and pages exported from frontend `src/data/cms.ts`; created once, then edited from the dashboard.
  const content = JSON.parse(readFileSync(new URL('./seed-data/site-content.json', import.meta.url), 'utf8')) as Record<string, object>;
  for (const [key, bodyAr] of Object.entries(content)) {
    await prisma.siteContent.upsert({ where: { key }, update: {}, create: { key, bodyAr } });
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
