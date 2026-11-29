import { z } from 'zod';

const platform = {
  telegram: 'Telegram', instagram: 'Instagram', vk: 'ВКонтакте', email: 'Электронная почта',
  boosty: 'Boosty', patreon: 'Patreon', site: 'Сайт', discord: 'Discord',
};

export type BlogSocialKind = keyof typeof platform;
const slug = /^[a-z\d_.-]{2,100}$/i;

function webUrl(value: string): URL | null {
  try {
    if (/\s|\\/u.test(value)) return null;
    const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value.replace(/^\/\//, '')}`);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function normalizeBlogSocial(kind: BlogSocialKind, input: string): string | null {
  const value = input.trim();
  if (!value) return '';
  if (kind === 'email') {
    const email = value.replace(/^mailto:/i, '');
    return z.string().email().safeParse(email).success ? email : null;
  }
  if (kind === 'site') return webUrl(value)?.href ?? null;
  const handle = value.replace(/^@/, '');
  const bare = !value.includes('/') && !value.includes(':');
  const socialHosts = ['t.me', 'telegram.me', 'instagram.com', 'vk.com', 'vk.ru', 'boosty.to', 'patreon.com', 'discord.com', 'discord.gg'];
  if (bare && socialHosts.includes(handle.toLowerCase().replace(/^www\./, ''))) return null;
  const url = bare ? null : webUrl(value);
  if ((!bare && !url) || url?.port) return null;
  const hostname = url?.hostname.toLowerCase().replace(/^www\./, '');
  const path = url?.pathname.replace(/\/+$/, '') ?? '';
  switch (kind) {
    case 'telegram':
      if (bare) return /^[\w]{4,32}$/.test(handle) ? `https://t.me/${handle}` : null;
      return (hostname === 't.me' || hostname === 'telegram.me')
        && /^\/(?:[\w]{4,32}|s\/[\w]{4,32}|(?:\+|joinchat\/)[\w-]{6,100})$/.test(path) ? `https://t.me${path}` : null;
    case 'instagram': {
      const name = bare ? handle : hostname === 'instagram.com' ? path.slice(1) : '';
      return /^[\w.]{1,30}$/.test(name) && !/^\.|\.$|\.\./.test(name) ? `https://www.instagram.com/${name}/` : null;
    }
    case 'vk': {
      const name = bare ? handle : (hostname === 'vk.com' || hostname === 'vk.ru') ? path.slice(1) : '';
      return /^[a-z\d_\.]{2,32}$/i.test(name) ? `https://vk.com/${name}` : null;
    }
    case 'boosty': {
      const name = bare ? handle : hostname === 'boosty.to' ? path.slice(1) : '';
      return slug.test(name) ? `https://boosty.to/${name}` : null;
    }
    case 'patreon':
      if (bare) return slug.test(handle) ? `https://www.patreon.com/${handle}` : null;
      return hostname === 'patreon.com' && /^\/(?:c\/)?[a-z\d_.-]{2,100}$/i.test(path) ? `https://www.patreon.com${path}` : null;
    case 'discord':
      if (hostname === 'discord.gg' && /^\/[a-z\d_-]{2,40}$/i.test(path)) return `https://discord.gg${path}`;
      if (hostname === 'discord.com' && /^\/invite\/[a-z\d_-]{2,40}$/i.test(path)) return `https://discord.gg/${path.split('/').at(-1)}`;
      if (hostname === 'discord.com' && /^\/users\/\d{17,20}$/.test(path)) return `https://discord.com${path}`;
      return null;
  }
}

function field(kind: BlogSocialKind) {
  return z.string().max(300).transform((value, ctx) => {
    const link = normalizeBlogSocial(kind, value);
    if (link !== null) return link;
    ctx.addIssue({ code: 'custom', message: `Неверный формат для «${platform[kind]}».` });
    return z.NEVER;
  }).optional();
}

export const blogSocialLinksSchema = z.object({
  telegram: field('telegram'), instagram: field('instagram'), vk: field('vk'), email: field('email'),
  boosty: field('boosty'), patreon: field('patreon'), site: field('site'), discord: field('discord'),
}).transform((links) => Object.fromEntries(Object.entries(links).filter(([, url]) => Boolean(url))));
