import argon2 from 'argon2';

/**
 * W2 password rules for admin-issued temporary passwords and user-chosen passwords: 10–128 characters with at
 * least one letter and one digit. Passwords are only ever stored as argon2 hashes; never logged or audited.
 */
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;
export const PASSWORD_PATTERN = /^(?=.*[A-Za-z؀-ۿ])(?=.*\d).+$/;

/**
 * Customers (client request) may choose simple passwords such as "123456" or a short name: 6–128 characters, any
 * characters. Dashboard accounts (admin / staff) keep the strong rule above.
 */
export const CUSTOMER_PASSWORD_MIN_LENGTH = 6;

export function isAcceptableCustomerPassword(value: string): boolean {
  return typeof value === 'string' && value.trim().length >= CUSTOMER_PASSWORD_MIN_LENGTH && value.length <= PASSWORD_MAX_LENGTH;
}

export function isAcceptablePassword(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length >= PASSWORD_MIN_LENGTH &&
    value.length <= PASSWORD_MAX_LENGTH &&
    PASSWORD_PATTERN.test(value)
  );
}

export function hashPassword(value: string): Promise<string> {
  return argon2.hash(value);
}
