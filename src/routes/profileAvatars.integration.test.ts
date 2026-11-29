import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { makeSignature } from 'better-auth/crypto';
import sharp from 'sharp';

test('avatar history preserves a legacy photo and isolates mutations by owner', async () => {
  const databaseUrl = process.env.SECURITY_TEST_DATABASE_URL;
  assert.ok(databaseUrl);
  assert.match(new URL(databaseUrl).pathname, /^\/ow_avatars_qa_[a-z0-9_]+$/);
  const origin = 'http://localhost:42891';
  const secret = 'profile-avatar-qa-local-only-secret-value';
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl, NODE_ENV: 'test', LOG_LEVEL: 'fatal',
    BETTER_AUTH_URL: origin, FRONTEND_URL: origin, CORS_ORIGIN: origin,
    BETTER_AUTH_SECRET: secret, RESEND_API_KEY: '', SENTRY_DSN: '',
  });

  const { buildApp } = await import('../app.js');
  const { prisma } = await import('../lib/prisma.js');
  const app = await buildApp();
  const users: string[] = [];
  async function account(settings: PrismaSettings = {}) {
    const suffix = randomUUID();
    const owner = await prisma.user.create({ data: { email: suffix + '@example.org', settings } });
    users.push(owner.id);
    const token = randomUUID();
    await prisma.session.create({ data: { userId: owner.id, token, expiresAt: new Date(Date.now() + 300_000) } });
    return 'nesow.session_token=' + encodeURIComponent(token + '.' + await makeSignature(token, secret));
  }
  type PrismaSettings = Record<string, string>;
  const path = '/api/me/avatars';
  const photo = async (background: string) => 'data:image/jpeg;base64,' + (await sharp({
    create: { width: 8, height: 16, channels: 3, background },
  }).jpeg().toBuffer()).toString('base64');

  try {
    const red = await photo('#ea5544');
    const blue = await photo('#1166dd');
    const green = await photo('#118833');
    const owner = await account({ avatar: red, bio: 'Биография' });
    const other = await account();
    const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', suffix = '', payload?: object, cookie = owner) =>
      app.inject({ method, url: path + suffix, headers: { origin, cookie }, payload });

    assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 401);
    const current = await send('GET');
    assert.equal(current.statusCode, 200, current.body);
    assert.equal(current.headers['cache-control'], 'private, no-store');
    assert.deepEqual(current.json(), { activeId: 'current', photos: [{ id: 'current', createdAt: null }] });
    assert.equal((await send('GET', '/current')).json().source, red);
    assert.equal((await send('POST', '', { source: 'data:image/jpeg;base64,/9j/AAAA' })).statusCode, 400);

    const additions = await Promise.all([send('POST', '', { source: blue }), send('POST', '', { source: green })]);
    for (const result of additions) assert.equal(result.statusCode, 200);
    const album = (await send('GET')).json();
    assert.equal(album.photos.length, 3);
    const [latest, earlier, legacy] = album.photos.map((p: { id: string }) => p.id);
    assert.equal((await send('GET', '/' + legacy)).json().source, red);
    assert.equal((await send('GET', '/' + latest, undefined, other)).statusCode, 404);
    assert.equal((await send('PATCH', '/' + latest, undefined, other)).statusCode, 404);
    assert.equal((await send('DELETE', '/' + latest, undefined, other)).statusCode, 404);

    const replaced = (await send('PUT', '/' + earlier, { source: red })).json();
    assert.equal(replaced.activeId, album.activeId);
    assert.equal(replaced.settings.bio, 'Биография');
    assert.equal((await send('GET', '/' + earlier)).json().source, red);
    const selected = (await send('PATCH', '/' + earlier)).json();
    assert.equal(selected.activeId, earlier);
    assert.equal(selected.settings.avatar, red);

    const remaining = (await send('DELETE', '/' + earlier)).json();
    assert.equal(remaining.activeId, latest);
    await send('DELETE', '/' + latest);
    const empty = (await send('DELETE', '/' + legacy)).json();
    assert.deepEqual(empty.photos, []);
    assert.equal(empty.settings.avatar, '');
    assert.equal((await send('GET', '/' + legacy)).statusCode, 404);
  } finally {
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await app.close();
    await prisma.$disconnect();
  }
});
