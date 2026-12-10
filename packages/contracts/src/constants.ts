export const ROLE_VALUES = ['ADMINISTRATOR', 'DEVELOPER'] as const;
export type Role = (typeof ROLE_VALUES)[number];

export const CSRF_HEADER_NAME = 'x-csrf-token';
export const DEFAULT_API_BASE_URL = '/api/v1';

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function slugifyProjectName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'project';
}
