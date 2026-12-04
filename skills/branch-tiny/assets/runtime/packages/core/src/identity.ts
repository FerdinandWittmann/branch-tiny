import { z } from 'zod';

export const primaryColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

// Stable artwork/color pairs, chosen from each illustration. 06 belongs to Branch.
export const slugPalette = [
  { number: 1, primaryColor: '#9B3B73' },
  { number: 2, primaryColor: '#355C7D' },
  { number: 3, primaryColor: '#52752F' },
  { number: 4, primaryColor: '#A24676' },
  { number: 5, primaryColor: '#287A24' },
  { number: 6, primaryColor: '#C84438' },
  { number: 7, primaryColor: '#AA5567' },
  { number: 8, primaryColor: '#34466F' },
  { number: 9, primaryColor: '#947019' },
  { number: 10, primaryColor: '#557F28' },
  { number: 11, primaryColor: '#745864' },
  { number: 12, primaryColor: '#BE337C' },
  { number: 13, primaryColor: '#B13C83' },
  { number: 14, primaryColor: '#A8621B' },
  { number: 15, primaryColor: '#4E62A2' },
  { number: 16, primaryColor: '#536789' },
  { number: 17, primaryColor: '#8D551D' },
] as const;
export const appSlugs = slugPalette.filter(slug => slug.number !== 6);
export const appColors = appSlugs.map(slug => slug.primaryColor);

export function appPrimaryColor(title: string | null | undefined, savedColor?: string): string {
  const parsed = primaryColorSchema.safeParse(savedColor);
  if (parsed.success) return parsed.data.toUpperCase();
  // Use the whole name for a varied, repeatable default; saved choices stay stable.
  const name = (title ?? '').trim().normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase();
  let hash = 2166136261;
  for (const letter of name) hash = Math.imul(hash ^ letter.codePointAt(0)!, 16777619) >>> 0;
  return appColors[hash % appColors.length];
}
