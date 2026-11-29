import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

test('RPG allocates one point per level and serializes concurrent spends', async () => {
  const databaseUrl = process.env.SECURITY_TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'Specify an isolated local RPG test database');
  const db = new URL(databaseUrl);
  assert.match(db.hostname, /^(localhost|127\.0\.0\.1)$/);
  assert.match(db.pathname, /^\/ow_economy_qa_before_\d+$/);
  const origin = 'http://localhost:5541';
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl, NODE_ENV: 'test', LOG_LEVEL: 'fatal', BETTER_AUTH_URL: origin,
    FRONTEND_URL: origin, CORS_ORIGIN: origin, BETTER_AUTH_SECRET: 'local-rpg-integration-fixture-only',
    REQUIRE_EMAIL_VERIFICATION: 'false', RESEND_API_KEY: '', SENTRY_DSN: '',
  });
  const { buildApp } = await import('../app.js');
  const { prisma } = await import('../lib/prisma.js');
  const app = await buildApp();
  let owner: string | undefined;
  const projects: string[] = [];
  try {
    const signup = await app.inject({
      method: 'POST', url: '/api/auth/sign-up/email', headers: { origin },
      payload: { email: `rpg-${randomUUID()}@example.org`, password: 'Local-Rpg-Test-Password', name: 'RPG QA' },
    });
    assert.equal(signup.statusCode, 200, signup.body);
    const userId: string = signup.json().user.id;
    owner = userId;
    const cookie = signup.cookies.map((row) => `${row.name}=${encodeURIComponent(row.value)}`).join('; ');
    const world = await prisma.project.create({
      data: { ownerId: userId, name: 'Мир', settings: { systemModules: [
        { id: 'rpg', enabled: true, params: [{ key: 'lvl', base: 1 }] },
        { id: 'rpgTraits', enabled: true, params: [{ key: 'power' }, { key: 'agility' }] },
        { id: 'rpgExtra', enabled: true, params: [{ key: 'blow' }] },
      ] } },
    });
    projects.push(world.id);
    const book = await prisma.project.create({ data: { ownerId: userId, name: 'Книга', universeId: world.id } });
    projects.unshift(book.id);
    const hero = await prisma.character.create({ data: { projectId: world.id, name: 'Герой' } });
    const stranger = await prisma.character.create({ data: { projectId: book.id, name: 'Чужой' } });
    await prisma.calculator.createMany({ data: ['lvl','power','agility','blow'].map((key) => ({
      projectId: world.id, key, name: key, kind: 'meter',
    })) });
    const root = `/api/projects/${book.id}/rpg/characters`;
    const path = `${root}/${hero.id}/points`;
    const request = (method: 'GET' | 'PUT', url: string, payload?: object) =>
      app.inject({ method, url, headers: { cookie, origin }, payload });
    assert.deepEqual((await request('GET', path)).json(), { level: 1, available: 1, allocations: {} });
    assert.equal((await request('GET', `${root}/${stranger.id}/points`)).statusCode, 404);
    assert.equal((await request('PUT', path + '/blow', { points: 1 })).statusCode, 400);
    const responses = await Promise.all([
      request('PUT', path + '/power', { points: 1 }),
      request('PUT', path + '/agility', { points: 1 }),
    ]);
    assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 409]);
    const winningKey = responses[0]!.statusCode === 200 ? 'power' : 'agility';
    assert.deepEqual((await request('PUT', path + '/' + winningKey, { points: 1 })).json(), {
      level: 1, available: 0, allocations: { [winningKey]: 1 },
    });
    const level = await prisma.calculator.findUniqueOrThrow({ where: { projectId_key: { projectId: world.id, key: 'lvl' } } });
    await prisma.characterLedger.create({
      data: { projectId: world.id, characterId: hero.id, calculatorId: level.id, delta: 1 },
    });
    assert.deepEqual((await request('GET', path)).json(), {
      level: 2, available: 1, allocations: { [winningKey]: 1 },
    });
    assert.equal((await request('PUT', path + '/' + winningKey, { points: 3 })).statusCode, 409);
    assert.equal((await request('PUT', path + '/' + winningKey, { points: 2 })).statusCode, 200);
    const persisted = await prisma.rpgPointAllocation.findMany({ where: { characterId: hero.id } });
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]!.points, 2);
  } finally {
    for (const id of projects) await prisma.project.delete({ where: { id } });
    if (owner) await prisma.user.delete({ where: { id: owner } });
    await app.close();
    await prisma.$disconnect();
  }
});
