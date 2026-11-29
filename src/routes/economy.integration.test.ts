import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

test('project economy saves currencies and route resources and reads ledger across books', async () => {
  const databaseUrl = process.env.SECURITY_TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'Specify an isolated local economy test database');
  const database = new URL(databaseUrl);
  assert.match(database.hostname, /^(localhost|127\.0\.0\.1)$/);
  assert.match(database.pathname, /^\/ow_economy_qa_[a-z0-9_]+$/);
  const origin = 'http://localhost:5505';
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl, NODE_ENV: 'test', LOG_LEVEL: 'fatal', BETTER_AUTH_URL: origin,
    FRONTEND_URL: origin, CORS_ORIGIN: origin, BETTER_AUTH_SECRET: 'local-economy-integration-fixture-only',
    REQUIRE_EMAIL_VERIFICATION: 'false', RESEND_API_KEY: '', SENTRY_DSN: '',
  });
  const { buildApp } = await import('../app.js');
  const { prisma } = await import('../lib/prisma.js');
  const app = await buildApp();
  const projects: string[] = [];
  let ownerId: string | undefined;
  try {
    const signup = await app.inject({
      method: 'POST', url: '/api/auth/sign-up/email', headers: { origin },
      payload: { email: `economy-${randomUUID()}@example.org`, password: 'Local-Test-Password-123', name: 'Economy QA' },
    });
    assert.equal(signup.statusCode, 200, signup.body);
    const userId: string = signup.json().user.id;
    ownerId = userId;
    const cookie = signup.cookies.map((row) => `${row.name}=${encodeURIComponent(row.value)}`).join('; ');
    const universe = await prisma.project.create({ data: { ownerId: userId, name: 'Вселенная' } });
    const second = await prisma.project.create({ data: { ownerId: userId, name: 'Другая книга', universeId: universe.id } });
    const foreign = await prisma.project.create({ data: { ownerId: userId, name: 'Другой мир' } });
    projects.push(second.id, universe.id, foreign.id);
    const faction = await prisma.dictionaryEntry.create({
      data: { projectId: universe.id, userId, kind: 'faction', value: 'Лига' },
    });
    const otherFaction = await prisma.dictionaryEntry.create({
      data: { projectId: foreign.id, userId, kind: 'faction', value: 'Другая лига' },
    });
    const request = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: object, projectId = second.id) => app.inject({
      method, url: `/api/projects/${projectId}/economy${path}`, headers: { cookie, origin }, payload,
    });
    assert.equal((await request('PUT', '/coins/crown', { name: 'Крона', factionId: otherFaction.id, createOnly: true })).statusCode, 400);
    const coin = await request('PUT', '/coins/crown', { name: 'Крона', factionId: faction.id, unit: 'кр', base: true, createOnly: true });
    assert.equal(coin.statusCode, 200, coin.body);
    const currencyId: string = coin.json().currency.id;
    assert.equal((await request('PUT', '/coins/crown', { name: 'Дубль', createOnly: true })).statusCode, 409);
    await prisma.dictionaryEntry.update({ where: { id: faction.id }, data: { value: 'Северная лига' } });
    const renamed = await request('PUT', '/coins/crown', { name: 'Новая крона', base: true });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.equal(renamed.json().currency.faction.value, 'Северная лига');
    const legacy = await request('PUT', '/coins/zm', { name: 'Старые монеты', base: true });
    assert.equal(legacy.statusCode, 200, legacy.body);
    const currencies = (await request('GET', '/currencies')).json().currencies;
    assert.deepEqual(currencies.filter((row: { exchangeRate: { base?: number } }) => row.exchangeRate.base === 1).map((row: { code: string }) => row.code), ['ZM']);
    const linked = await request('PUT', '/coins/sm', {
      name: 'Серебро', perBase: 12, seniorRate: { code: 'zm', value: 8.5 },
    });
    assert.equal(linked.statusCode, 200, linked.body);
    assert.deepEqual(linked.json().currency.exchangeRate, { perBase: 12, 'senior:ZM': 8.5 });
    const cleared = await request('PUT', '/coins/sm', { name: 'Серебро', seniorRate: { code: 'zm', value: null } });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.deepEqual(cleared.json().currency.exchangeRate, { perBase: 12, 'senior:ZM': 0 });
    assert.equal((await request('PUT', '/coins/sm', { name: 'Серебро', seniorRate: { code: 'sm', value: 2 } })).statusCode, 400);
    assert.equal((await request('PUT', '/coins/sm', { name: 'Серебро', seniorRate: { code: 'missing', value: 2 } })).statusCode, 400);
    assert.equal((await request('PUT', '/coins/sm', { name: 'Серебро', seniorRate: { code: 'zm', value: -2 } })).statusCode, 400);
    const layer = await request('POST', '/currency-systems', { name: 'Северные жетоны' });
    assert.equal(layer.statusCode, 201, layer.body);
    const systemId: string = layer.json().system.id;
    assert.equal((await request('POST', '/currency-systems', { name: 'северные жетоны' })).statusCode, 409);
    assert.equal((await request('PATCH', `/currency-systems/${systemId}`, { name: 'Северные марки' })).statusCode, 200);
    const senior = await request('PUT', '/coins/mark', { name: 'Марка', systemId, createOnly: true });
    assert.equal(senior.statusCode, 200, senior.body);
    const junior = await request('PUT', '/coins/chip', {
      name: 'Жетон', systemId, createOnly: true, seniorRate: { code: 'mark', value: 20 },
    });
    assert.equal(junior.statusCode, 200, junior.body);
    assert.equal(junior.json().currency.exchangeRate['senior:MARK'], 20);
    assert.equal((await request('PUT', '/coins/chip', {
      name: 'Жетон', seniorRate: { code: 'zm', value: 3 },
    })).statusCode, 400);
    const systems = await request('GET', '/currency-systems');
    assert.deepEqual(systems.json().systems, [{ id: systemId, name: 'Северные марки', codes: ['MARK', 'CHIP'] }]);
    assert.equal((await request('PUT', '/coins/chip', { name: 'Жетон', systemId: 'default' })).statusCode, 200);
    assert.equal((await request('DELETE', '/coins/mark')).statusCode, 204);
    assert.deepEqual((await request('GET', '/currency-systems')).json().systems[0].codes, []);

    const calc = await prisma.calculator.findUniqueOrThrow({ where: { projectId_key: { projectId: universe.id, key: 'crown' } } });
    assert.equal(calc.name, 'Новая крона');
    assert.equal(calc.unit, 'кр');

    const resource = await request('POST', '/resources', {
      name: 'Соль', category: 'material', currencyId, imageUrl: 'https://images.example.org/salt.png',
    });
    assert.equal(resource.statusCode, 201, resource.body);
    const salt: string = resource.json().resource.id;
    const ore = await prisma.resource.create({ data: { projectId: universe.id, name: 'Руда', category: 'mineral' } });
    const foreignResource = await prisma.resource.create({ data: { projectId: foreign.id, name: 'Камень', category: 'mineral' } });
    const first = await prisma.location.create({ data: { projectId: universe.id, name: 'Откуда' } });
    const last = await prisma.location.create({ data: { projectId: universe.id, name: 'Куда' } });
    assert.equal((await request('POST', '/trade-routes', { name: 'Чужой ресурс', resourceIds: [foreignResource.id] })).statusCode, 400);
    const route = await request('POST', '/trade-routes', {
      name: 'Путь', fromLocationId: first.id, toLocationId: last.id, resourceIds: [salt, ore.id, salt],
    });
    assert.equal(route.statusCode, 201, route.body);
    const routeId: string = route.json().tradeRoute.id;
    assert.equal(route.json().tradeRoute.resources.length, 2);
    assert.equal((await request('PATCH', `/trade-routes/${routeId}`, { toLocationId: first.id })).statusCode, 400);
    const patched = await request('PATCH', `/trade-routes/${routeId}`, { resourceIds: [ore.id] });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.deepEqual(patched.json().tradeRoute.resources.map((row: { resource: { id: string } }) => row.resource.id), [ore.id]);
    assert.equal((await request('DELETE', `/resources/${ore.id}`)).statusCode, 204);
    assert.equal(await prisma.tradeRouteResource.count({ where: { routeId } }), 0);

    const event = await prisma.timelineEvent.create({ data: { projectId: universe.id, name: 'Прибытие', at: '01:02:1110' } });
    const heading = await prisma.chapter.create({ data: { projectId: second.id, title: 'Порт', eventId: event.id } });
    const scene = await prisma.chapter.create({ data: { projectId: second.id, parentId: heading.id, kind: 'scene', title: 'Причал' } });
    const character = await prisma.character.create({ data: { projectId: universe.id, name: 'Купец' } });
    const item = await prisma.calculator.create({ data: { projectId: universe.id, key: 'swordqa', name: 'Меч', kind: 'item' } });
    await prisma.characterLedger.createMany({
      data: [
        ...Array.from({ length: 27 }, () => ({
          projectId: universe.id, characterId: character.id, calculatorId: calc.id, chapterId: scene.id, delta: 1,
        })),
        { projectId: universe.id, characterId: character.id, calculatorId: item.id, chapterId: scene.id, delta: 2 },
      ],
    });
    const historyPath = `/wallets/${character.id}/history`;
    const history = await request('GET', historyPath);
    assert.equal(history.statusCode, 200, history.body);
    const body = history.json();
    assert.equal(body.entries.length, 25);
    assert.ok(body.entries.every((row: { calculator: { key: string }; chapter: { projectId: string; parentTitle: string }; events: Array<{ id: string }> }) =>
      row.calculator.key === 'crown' && row.chapter.projectId === second.id && row.chapter.parentTitle === 'Порт' && row.events[0]?.id === event.id));
    const page = await request('GET', `${historyPath}?${new URLSearchParams(body.next)}`);
    assert.equal(page.statusCode, 200, page.body);
    assert.equal(page.json().entries.length, 2);
    assert.equal(page.json().next, null);
    assert.equal(new Set([...body.entries, ...page.json().entries].map((row) => row.id)).size, 27);
    assert.equal((await request('GET', historyPath, undefined, foreign.id)).statusCode, 404);
    assert.equal((await request('DELETE', '/coins/crown')).statusCode, 409);
  } finally {
    for (const id of projects) await prisma.project.delete({ where: { id } });
    if (ownerId) await prisma.user.delete({ where: { id: ownerId } });
    await app.close();
    await prisma.$disconnect();
  }
});
