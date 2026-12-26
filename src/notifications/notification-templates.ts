/**
 * Customer notification texts with placeholders. These are the built-in texts; the dashboard can override each part
 * (notification_templates) and turn an event off. Placeholders are filled when the notification is sent:
 *   {service} {date} {time}   every booking event
 *   {fee_note}                BOOKING_CANCELLED: the cancellation fee sentence, or nothing
 *   {amount} {reason_note}    payment events
 *   {destination} {refund_note} PAYMENT_REFUNDED: where the money went, and when to expect it
 *   {review_link}             BOOKING_COMPLETED: the customer's booking page, where she rates the session
 */
import type { CustomerEventKind } from './customer-notifier.service.js';

export interface TemplateText {
  titleAr: string;
  bodyAr: string;
  titleEn: string;
  bodyEn: string;
}

/** Gift card events (management 2026-12-17: both people are told once the admin issues the card). */
export type GiftEventKind = 'GIFT_CARD_SENT' | 'GIFT_CARD_RECEIVED';
export type TemplateKey = CustomerEventKind | GiftEventKind;

export interface TemplateMeta {
  key: TemplateKey;
  labelAr: string;
  labelEn: string;
  placeholders: string[];
}

const BOOKING = ['{service}', '{date}', '{time}'];

/** Dashboard order: the events management asked about first. */
export const TEMPLATE_EVENTS: readonly TemplateMeta[] = [
  { key: 'BOOKING_CONFIRMED', labelAr: 'تأكيد الحجز', labelEn: 'Booking confirmed', placeholders: BOOKING },
  { key: 'BOOKING_RESCHEDULED', labelAr: 'تعديل موعد الحجز', labelEn: 'Booking rescheduled', placeholders: BOOKING },
  { key: 'BOOKING_COMPLETED', labelAr: 'انتهاء الجلسة وطلب التقييم', labelEn: 'Session completed (review request)', placeholders: [...BOOKING, '{review_link}'] },
  { key: 'BOOKING_REMINDER', labelAr: 'التذكير بموعد الجلسة', labelEn: 'Appointment reminder', placeholders: BOOKING },
  { key: 'BOOKING_CREATED', labelAr: 'استلام حجز جديد', labelEn: 'Booking received', placeholders: BOOKING },
  { key: 'BOOKING_STAFF_CHANGED', labelAr: 'تغيير الأخصائية', labelEn: 'Specialist changed', placeholders: BOOKING },
  { key: 'BOOKING_ON_THE_WAY', labelAr: 'الأخصائية في الطريق', labelEn: 'Specialist on the way', placeholders: BOOKING },
  { key: 'BOOKING_CANCELLED', labelAr: 'إلغاء الحجز', labelEn: 'Booking cancelled', placeholders: [...BOOKING, '{fee_note}'] },
  { key: 'BOOKING_EXPIRED', labelAr: 'إلغاء تلقائي لحجز غير مؤكد', labelEn: 'Unconfirmed booking cancelled', placeholders: [...BOOKING, '{reason_note}', '{fee_note}'] },
  { key: 'PAYMENT_CONFIRMED', labelAr: 'تأكيد الدفعة', labelEn: 'Payment confirmed', placeholders: [...BOOKING, '{amount}'] },
  { key: 'GIFT_CARD_RECEIVED', labelAr: 'وصول هدية (للمُهدى إليه)', labelEn: 'Gift received (recipient)', placeholders: ['{recipient}', '{sender}', '{amount}', '{code}', '{expires}', '{message_note}'] },
  { key: 'GIFT_CARD_SENT', labelAr: 'إرسال الهدية (لمُرسل الهدية)', labelEn: 'Gift sent (buyer)', placeholders: ['{recipient}', '{sender}', '{amount}', '{code_last4}', '{expires}'] },
  { key: 'PAYMENT_REJECTED', labelAr: 'رفض الدفعة', labelEn: 'Payment rejected', placeholders: [...BOOKING, '{amount}', '{reason_note}'] },
  { key: 'PAYMENT_REFUNDED', labelAr: 'استرجاع مبلغ', labelEn: 'Payment refunded', placeholders: [...BOOKING, '{amount}', '{destination}', '{refund_note}'] },
];

export const TEMPLATE_KEYS = TEMPLATE_EVENTS.map((e) => e.key);

/** Default reminder lead time (management decision 2026-12-17: one hour before the session). */
export const DEFAULT_REMINDER_MINUTES = 120;
export const MIN_REMINDER_MINUTES = 15;
export const MAX_REMINDER_MINUTES = 48 * 60;

const WHEN_AR = '{service} يوم {date} الساعة {time}';
const WHEN_EN = '{service} on {date} at {time}';

export const DEFAULT_TEMPLATES: Record<TemplateKey, TemplateText> = {
  GIFT_CARD_RECEIVED: {
    titleAr: 'وصلتك هدية من {sender}',
    bodyAr: 'أهلاً {recipient}، وصلتك من {sender} بطاقة هدية من ليتس ريلاكس بقيمة {amount}.{message_note} كود البطاقة: {code} (صالح حتى {expires}). استخدمه عند الدفع في حجزك القادم.',
    titleEn: 'You received a gift from {sender}',
    bodyEn: 'Hi {recipient}, {sender} sent you a Let\'s Relax gift card worth {amount}.{message_note} Gift card code: {code} (valid until {expires}). Use it at checkout on your next booking.',
  },
  GIFT_CARD_SENT: {
    titleAr: 'تم إرسال هديتك',
    bodyAr: 'تم إصدار بطاقة الهدية بقيمة {amount} وإرسالها إلى {recipient}. البطاقة تنتهي بـ {code_last4} وصالحة حتى {expires}.',
    titleEn: 'Your gift was sent',
    bodyEn: 'The {amount} gift card was issued and sent to {recipient}. The card ends in {code_last4} and is valid until {expires}.',
  },
  BOOKING_CREATED: {
    titleAr: 'تم استلام حجزك',
    bodyAr: `استلمنا حجزك: ${WHEN_AR}. طلبك بانتظار تأكيد الفريق، وسنتواصل معك إن احتجنا إلى تعديل الموعد.`,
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
    bodyAr: `اكتملت جلستك: ${WHEN_AR}. نتمنى أن تكون تجربة مريحة، ويسعدنا تقييمك للجلسة من هنا: {review_link}`,
    titleEn: 'Thank you for your visit',
    bodyEn: `Your session is complete: ${WHEN_EN}. We hope you enjoyed it, and we'd love your rating here: {review_link}`,
  },
  BOOKING_REMINDER: {
    titleAr: 'تذكير بموعدك',
    bodyAr: `نذكّرك بموعدك: ${WHEN_AR}. ستصلك الأخصائية في الموعد.`,
    titleEn: 'Appointment reminder',
    bodyEn: `A reminder of your appointment: ${WHEN_EN}. Your specialist will arrive on time.`,
  },
  BOOKING_EXPIRED: {
    titleAr: 'تم إلغاء الحجز تلقائياً',
    bodyAr: `تم إلغاء حجزك تلقائياً: ${WHEN_AR}.{reason_note}.{fee_note} يمكنك حجز موعد جديد في أي وقت.`,
    titleEn: 'Booking cancelled automatically',
    bodyEn: `Your booking was cancelled automatically: ${WHEN_EN}.{reason_note}.{fee_note} You can book a new time whenever you like.`,
  },
  BOOKING_ON_THE_WAY: {
    titleAr: 'الأخصائية في الطريق إليك',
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
  PAYMENT_REFUNDED: {
    titleAr: 'تم استرجاع مبلغك',
    bodyAr: 'أعدنا {amount} {destination} عن حجزك الملغي: {service} يوم {date} الساعة {time}.{refund_note}',
    titleEn: 'Your payment was refunded',
    bodyEn: `We returned {amount} {destination} for your cancelled booking: ${WHEN_EN}.{refund_note}`,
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
  return text.replace(/\{([a-z0-9_]+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m));
}
