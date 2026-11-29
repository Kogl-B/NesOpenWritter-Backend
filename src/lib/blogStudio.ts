import { createHash } from 'node:crypto';
import { z } from 'zod';
import { blogSocialLinksSchema } from './blogSocialLinks.js';
import { prisma } from './prisma.js';

export const blogStudioSchema = z.object({
  status: z.string().trim().max(70).default(''),
  motto: z.string().trim().max(180).default(''),
  coverPosition: z.number().int().min(0).max(100).default(50),
  pageBackground: z.enum(['theme', 'paper', 'sand', 'slate']).default('theme'),
  allowChat: z.boolean().default(true),
  allowDonations: z.boolean().default(true),
  socialLinks: blogSocialLinksSchema.optional(),
});

export function readBlogStudio(value: unknown) {
  const parsed = blogStudioSchema.safeParse(value ?? {});
  const studio = parsed.success ? parsed.data : blogStudioSchema.parse({});
  return { ...studio, socialLinks: studio.socialLinks ?? {} };
}

export const blogMediaColumns = {
  cover: 'coverImage', avatar: 'avatarImage', background: 'backgroundImage',
} as const;
const jpegPrefix = 'data:image/jpeg;base64,';

export function blogJpeg(value: string): Buffer | null {
  if (!value.startsWith(jpegPrefix)) return null;
  const encoded = value.slice(jpegPrefix.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length <= 8 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
      bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9 || bytes.toString('base64') !== encoded) return null;
  return bytes;
}

function blogImage(max: number) {
  return z.string().max(max).refine((value) => blogJpeg(value) !== null, 'Допустимо только изображение JPEG.').nullable().optional();
}

export const blogImagesSchema = z.object({
  cover: blogImage(360_000), avatar: blogImage(120_000), background: blogImage(360_000),
});

export function blogMediaLinks(authorId: string, profile?: Partial<Record<(typeof blogMediaColumns)[keyof typeof blogMediaColumns], string | null>> | null) {
  return Object.fromEntries(Object.entries(blogMediaColumns).flatMap(([kind, field]) => {
    const image = profile?.[field];
    if (!image) return [];
    const version = createHash('sha256').update(image).digest('hex').slice(0, 16);
    return [[kind, `/api/blog/authors/${encodeURIComponent(authorId)}/imagery/${kind}?v=${version}`]];
  }));
}

export async function readBlogGoals(authorId: string, activeOnly: boolean) {
  const goals = await prisma.blogGoal.findMany({
    where: { authorId, ...(activeOnly ? { active: true } : {}) },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  if (!goals.length) return [];
  const sums = await prisma.blogWalletDonation.groupBy({
    by: ['goalId'],
    where: { authorId, goalId: { in: goals.map(({ id }) => id) } },
    _sum: { amountCents: true, feeCents: true },
  });
  const totals = new Map(sums.map((sum) => [sum.goalId, (sum._sum.amountCents ?? 0) - (sum._sum.feeCents ?? 0)]));
  return goals.map((goal) => ({ ...goal, raisedCents: totals.get(goal.id) ?? 0 }));
}
