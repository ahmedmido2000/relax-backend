/**
 * Customer notification texts with placeholders. These are the built-in texts; the dashboard can override each part
 * (notification_templates) and turn an event off. Placeholders are filled when the notification is sent:
 *   {service} {date} {time}   every booking event
 *   {fee_note}                BOOKING_CANCELLED: the cancellation fee sentence, or nothing
 *   {amount} {reason_note}    payment events
 */
import type { CustomerEventKind } from './customer-notifier.service.js';

export interface TemplateText {
  titleAr: string;
  bodyAr: string;
  titleEn: string;
  bodyEn: string;
}

export interface TemplateMeta {
  key: CustomerEventKind;
  labelAr: string;
  labelEn: string;
  placeholders: string[];
}

const BOOKING = ['{service}', '{date}', '{time}'];

/** Dashboard order: the events management asked about first. */
export const TEMPLATE_EVENTS: readonly TemplateMeta[] = [
  { key: 'BOOKING_CONFIRMED', labelAr: 'تأكيد الحجز', labelEn: 'Booking confirmed', placeholders: BOOKING },
  { key: 'BOOKING_RESCHEDULED', labelAr: 'تعديل موعد الحجز', labelEn: 'Booking rescheduled', placeholders: BOOKING },
  { key: 'BOOKING_COMPLETED', labelAr: 'انتهاء الجلسة وطلب التقييم', labelEn: 'Session completed (review request)', placeholders: BOOKING },
  { key: 'BOOKING_REMINDER', labelAr: 'التذكير بموعد الجلسة', labelEn: 'Appointment reminder', placeholders: BOOKING },
  { key: 'BOOKING_CREATED', labelAr: 'استلام حجز جديد', labelEn: 'Booking received', placeholders: BOOKING },
  { key: 'BOOKING_STAFF_CHANGED', labelAr: 'تغيير الأخصائية', labelEn: 'Specialist changed', placeholders: BOOKING },
  { key: 'BOOKING_ON_THE_WAY', labelAr: 'الأخصائية في الطريق', labelEn: 'Specialist on the way', placeholders: BOOKING },
  { key: 'BOOKING_CANCELLED', labelAr: 'إلغاء الحجز', labelEn: 'Booking cancelled', placeholders: [...BOOKING, '{fee_note}'] },
  { key: 'BOOKING_EXPIRED', labelAr: 'إلغاء تلقائي لحجز غير مؤكد', labelEn: 'Unconfirmed booking cancelled', placeholders: BOOKING },
  { key: 'PAYMENT_CONFIRMED', labelAr: 'تأكيد الدفعة', labelEn: 'Payment confirmed', placeholders: [...BOOKING, '{amount}'] },
  { key: 'PAYMENT_REJECTED', labelAr: 'رفض الدفعة', labelEn: 'Payment rejected', placeholders: [...BOOKING, '{amount}', '{reason_note}'] },
];

export const TEMPLATE_KEYS = TEMPLATE_EVENTS.map((e) => e.key);

/** Default reminder lead time (management decision 2026-12-17: one hour before the session). */
export const DEFAULT_REMINDER_MINUTES = 60;
export const MIN_REMINDER_MINUTES = 15;
export const MAX_REMINDER_MINUTES = 48 * 60;

const WHEN_AR = '{service} يوم {date} الساعة {time}';
const WHEN_EN = '{service} on {date} at {time}';

export const DEFAULT_TEMPLATES: Record<CustomerEventKind, TemplateText> = {
  BOOKING_CREATED: {
    titleAr: 'تم استلام حجزك',
    bodyAr: `استلمنا حجزك: ${WHEN_AR}. طلبك بانتظار تأكيد الفريق، وسنتواصل معك لو احتجنا نعدّل الموعد.`,
    titleEn: 'We received your booking',
    bodyEn: `We received your booking: ${WHEN_EN}. It's awaiting confirmation from our team, and we'll contact you if the time needs to change.`,
  },
  BOOKING_CONFIRMED: {
    titleAr: 'تم تأكيد حجزك',
    bodyAr: `تم تأكيد حجزك: ${WHEN_AR}.`,
    titleEn: 'Your booking is confirmed',
    bodyEn: `Your booking is confirmed: ${WHEN_EN}.`,
  },
  BOOKING_CANCELLED: {
    titleAr: 'تم إلغاء الحجز',
    bodyAr: `تم إلغاء حجزك: ${WHEN_AR}.{fee_note}`,
    titleEn: 'Booking cancelled',
    bodyEn: `Your booking was cancelled: ${WHEN_EN}.{fee_note}`,
  },
  BOOKING_COMPLETED: {
    titleAr: 'شكراً لزيارتك',
    bodyAr: `اكتملت جلستك: ${WHEN_AR}. نتمنى أن تكون تجربة مريحة، ويسعدنا تقييمك للجلسة من صفحة "حجوزاتي".`,
    titleEn: 'Thank you for your visit',
    bodyEn: `Your session is complete: ${WHEN_EN}. We hope you enjoyed it, and we'd love your rating from "My bookings".`,
  },
  BOOKING_REMINDER: {
    titleAr: 'تذكير بموعدك',
    bodyAr: `نذكّرك بموعدك: ${WHEN_AR}. الأخصائية هتوصلك في الميعاد.`,
    titleEn: 'Appointment reminder',
    bodyEn: `A reminder of your appointment: ${WHEN_EN}. Your specialist will arrive on time.`,
  },
  BOOKING_EXPIRED: {
    titleAr: 'تم إلغاء الحجز تلقائياً',
    bodyAr: `تم إلغاء حجزك لأنه لم يُؤكَّد في الوقت المحدد: ${WHEN_AR}. تقدرين تحجزين موعداً جديداً في أي وقت.`,
    titleEn: 'Booking cancelled automatically',
    bodyEn: `Your booking was cancelled because it wasn't confirmed in time: ${WHEN_EN}. You can book a new time whenever you like.`,
  },
  BOOKING_ON_THE_WAY: {
    titleAr: 'الأخصائية في الطريق إليكِ',
    bodyAr: `الأخصائية في طريقها لموعدك: ${WHEN_AR}.`,
    titleEn: 'Your specialist is on the way',
    bodyEn: `Your specialist is on her way to your appointment: ${WHEN_EN}.`,
  },
  BOOKING_RESCHEDULED: {
    titleAr: 'تم تعديل موعد حجزك',
    bodyAr: `موعدك الجديد: ${WHEN_AR}.`,
    titleEn: 'Your booking time changed',
    bodyEn: `Your new appointment: ${WHEN_EN}.`,
  },
  BOOKING_STAFF_CHANGED: {
    titleAr: 'تم تغيير الأخصائية',
    bodyAr: `تم إسناد أخصائية أخرى لحجزك: ${WHEN_AR}.`,
    titleEn: 'Your specialist changed',
    bodyEn: `Another specialist has been assigned to your booking: ${WHEN_EN}.`,
  },
  PAYMENT_CONFIRMED: {
    titleAr: 'تم تأكيد الدفعة',
    bodyAr: 'تم تأكيد استلام {amount} لحجز {service} يوم {date} الساعة {time}.',
    titleEn: 'Payment confirmed',
    bodyEn: `We confirmed receipt of {amount} for your booking: ${WHEN_EN}.`,
  },
  PAYMENT_REJECTED: {
    titleAr: 'تعذر تأكيد الدفعة',
    bodyAr: 'لم نتمكن من تأكيد دفعة {amount} لحجز {service} يوم {date} الساعة {time}.{reason_note}',
    titleEn: "We couldn't confirm your payment",
    bodyEn: `We couldn't confirm the payment of {amount} for your booking: ${WHEN_EN}.{reason_note}`,
  },
};

/** Fills {name} placeholders; unknown ones are left as typed. */
export function fillTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{([a-z_]+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m));
}
