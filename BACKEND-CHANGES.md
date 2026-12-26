# تغييرات الخلفية في `fix/audit-2026-12-24`

يجب نشر الخلفية قبل الواجهة. لا توجد متغيرات بيئة جديدة. يوجد migration واحد: `20261226120000_free_bookings_paid` (من طلب سابق للمالك)، ويُطبَّق تلقائيًا أثناء البناء على Vercel.

| الطلب | التغيير |
|---|---|
| `GET /availability/staff` | جديد، للإدارة: كل أخصائية ومتاحة أم لا، والسبب `OUTSIDE_SHIFT` / `TIME_OFF` / `BUSY` / `NOT_QUALIFIED` / `TOO_SOON` |
| `PATCH /bookings/:id/assignment` | الرمز `STAFF_NOT_AVAILABLE` (409) عند اختيار أخصائية غير متاحة |
| `POST /customers/:id/verify-email` | جديد، بصلاحية `clients:update`، ويُسجَّل `AUTH_EMAIL_VERIFIED_BY_ADMIN` |
| `GET /auth/code/channels` | حقل `emailVerification` |
| `POST /auth/verify-email/resend` | حقل `retryAfterSeconds` ثابت (60)، فلا يكشف وجود الحساب |
| `GET /setup-status` | خطوة `MAIL` |
| `GET /public/content/:key` | يرد 200 بقيمة فارغة و`updatedAt: null` لمحتوى معروف لم يُحرّر، و404 للمفتاح المجهول |
| الحجوزات والعمولات والمرتجعات والباقات | حقل `orderNumber`، وبحث وترتيب برقم الحجز |
| إشعار `BOOKING_EXPIRED` | يتضمن السبب، ويقبل النص المعدّل `{reason_note}` |

## البريد (البند 12)

البريد مُعدّ على Vercel من خلال Resend. عند النقل إلى استضافة العميل تُضبط هذه المتغيرات في إعدادات الخادم فقط، ولا تُكتب في المستودع: `MAIL_PROVIDER` و`MAIL_LINK_BASE_URL` ومفتاح Resend وعنوان المرسل (الأسماء في `.env.example`).
التحقق: خطوة البريد في «إعداد الحساب» تظهر مكتملة، ثم تسجيل حساب تجريبي ووصول رسالة التأكيد.
