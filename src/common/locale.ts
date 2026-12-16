/** Language a customer reads emails and notifications in. */
export type Locale = 'ar' | 'en';

/** `X-Relax-Lang: en` (sent by the English site) -> 'en'; anything else, including no header, -> 'ar'. */
export function localeFromHeader(value: string | string[] | undefined): Locale {
  const v = Array.isArray(value) ? value[0] : value;
  return v?.trim().toLowerCase() === 'en' ? 'en' : 'ar';
}

export const asLocale = (value: string | null | undefined): Locale => (value === 'en' ? 'en' : 'ar');
