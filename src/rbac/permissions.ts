/**
 * W2-F4 RBAC catalog: the single source of the seeded permissions and the 6 system roles. The f4_rbac migration
 * inserts exactly these rows (generated from this file; scripts/rbac.test.ts checks they match).
 *
 * Roles apply to ADMIN accounts only (STAFF and CLIENT keep @Roles). An ADMIN account with no role assignment is a
 * legacy full administrator (SYSTEM_ADMIN), so existing admins keep working unchanged.
 */

const RESOURCES = {
  bookings: { ar: 'الحجوزات', actions: ['read', 'create', 'update', 'cancel'] },
  payments: { ar: 'المدفوعات', actions: ['read', 'confirm', 'reject'] },
  staff: { ar: 'الأخصائيات', actions: ['read', 'create', 'update', 'deactivate', 'accounts'] },
  clients: { ar: 'العميلات', actions: ['read', 'update'] },
  services: { ar: 'الخدمات', actions: ['read', 'create', 'update', 'delete'] },
  categories: { ar: 'تصنيفات الخدمات', actions: ['read', 'create', 'update', 'delete'] },
  'add-ons': { ar: 'الإضافات', actions: ['read', 'create', 'update', 'delete'] },
  packages: { ar: 'الباقات', actions: ['read', 'create', 'update', 'delete'] },
  branches: { ar: 'الفروع', actions: ['read', 'create', 'update'] },
  cities: { ar: 'المدن', actions: ['read', 'create', 'update'] },
  reviews: { ar: 'التقييمات', actions: ['read', 'moderate'] },
  commissions: { ar: 'العمولات', actions: ['read', 'pay'] },
  coupons: { ar: 'الكوبونات', actions: ['read', 'create', 'update'] },
  offers: { ar: 'العروض التلقائية', actions: ['read', 'create', 'update'] },
  'gift-cards': { ar: 'بطاقات الهدايا', actions: ['read', 'create', 'update', 'cancel'] },
  loyalty: { ar: 'برنامج الولاء', actions: ['read', 'adjust'] },
  wallet: { ar: 'المحافظ', actions: ['read', 'credit'] },
  holidays: { ar: 'الإجازات الرسمية', actions: ['read', 'create', 'update', 'delete'] },
  'audit-log': { ar: 'سجل التدقيق', actions: ['read'] },
  reports: { ar: 'التقارير', actions: ['read'] },
  settings: { ar: 'الإعدادات', actions: ['read', 'update'] },
  roles: { ar: 'الأدوار والصلاحيات', actions: ['read', 'assign'] },
} as const;

const ACTIONS_AR: Record<string, string> = {
  read: 'عرض',
  create: 'إضافة',
  update: 'تعديل',
  delete: 'حذف',
  cancel: 'إلغاء',
  confirm: 'تأكيد',
  reject: 'رفض',
  deactivate: 'إيقاف وإعادة تفعيل',
  accounts: 'إدارة حسابات الدخول',
  moderate: 'نشر وإخفاء',
  pay: 'تسجيل دفع',
  adjust: 'تعديل إعدادات',
  credit: 'إضافة رصيد',
  assign: 'إسناد',
};

type Resources = typeof RESOURCES;
export type PermissionKey = { [R in keyof Resources]: `${R & string}:${Resources[R]['actions'][number]}` }[keyof Resources];

export interface PermissionDef {
  key: PermissionKey;
  resource: string;
  descriptionAr: string;
}

export const PERMISSIONS: readonly PermissionDef[] = Object.entries(RESOURCES).flatMap(([resource, r]) =>
  r.actions.map((action) => ({ key: `${resource}:${action}` as PermissionKey, resource, descriptionAr: `${ACTIONS_AR[action]} ${r.ar}` })),
);
export const ALL_PERMISSION_KEYS: readonly PermissionKey[] = PERMISSIONS.map((p) => p.key);

export const SYSTEM_ADMIN = 'SYSTEM_ADMIN';
export const BRANCH_MANAGER = 'BRANCH_MANAGER';
export type RoleKey = 'SYSTEM_ADMIN' | 'MANAGEMENT' | 'CUSTOMER_SERVICE' | 'ACCOUNTANT' | 'SUPERVISOR' | 'BRANCH_MANAGER';

const reads = ALL_PERMISSION_KEYS.filter((k) => k.endsWith(':read'));
const FIELD_OPS: PermissionKey[] = ['staff:read', 'staff:update', 'bookings:read', 'bookings:update', 'reports:read'];

export interface RoleDef {
  key: RoleKey;
  nameAr: string;
  permissions: readonly PermissionKey[];
  /** Assignment rule: BRANCH_MANAGER needs a branch; SYSTEM_ADMIN may not have one. */
  branch: 'required' | 'optional' | 'forbidden';
}

export const ROLES: readonly RoleDef[] = [
  { key: 'SYSTEM_ADMIN', nameAr: 'مدير النظام', permissions: ALL_PERMISSION_KEYS, branch: 'forbidden' },
  {
    key: 'MANAGEMENT',
    nameAr: 'الإدارة',
    // Read everything except settings; full bookings and staff management. No roles:assign, no settings:*.
    permissions: [
      ...reads.filter((k) => k !== 'settings:read'),
      'bookings:create', 'bookings:update', 'bookings:cancel', 'clients:update',
      'staff:create', 'staff:update', 'staff:deactivate', 'staff:accounts',
    ],
    branch: 'optional',
  },
  { key: 'CUSTOMER_SERVICE', nameAr: 'خدمة العملاء', permissions: ['bookings:read', 'bookings:update', 'clients:read', 'clients:update', 'reviews:read', 'reviews:moderate'], branch: 'optional' },
  {
    key: 'ACCOUNTANT',
    nameAr: 'المحاسب',
    permissions: ['payments:read', 'payments:confirm', 'payments:reject', 'commissions:read', 'commissions:pay', 'reports:read', 'bookings:read'],
    branch: 'optional',
  },
  { key: 'SUPERVISOR', nameAr: 'المشرف', permissions: FIELD_OPS, branch: 'optional' },
  { key: 'BRANCH_MANAGER', nameAr: 'مدير الفرع', permissions: FIELD_OPS, branch: 'required' },
];

/** Deterministic seed ids (the migration inserts these). */
export const roleSeedId = (key: string) => `role_${key.toLowerCase()}`;
export const permissionSeedId = (key: string) => `perm_${key.replace(/[:-]/g, '_')}`;
