import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const origin = 'http://127.0.0.1:5173';
test('concurrent chapter writes preserve both texts and never report a lost write as saved', {
  skip: process.env.MANUSCRIPT_IMPORT_LOCAL_QA !== '1',
}, async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert(['localhost', '127.0.0.1'].includes(url.hostname) && url.port === '5434' && url.pathname === '/nesopenwritter');
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'fatal', BETTER_AUTH_URL: origin,
    FRONTEND_URL: origin, CORS_ORIGIN: origin, SENTRY_DSN: '' });
  const { prisma } = await import('../lib/prisma.js');
  const { auth } = await import('../lib/auth.js');
  const { buildApp } = await import('../app.js');
  const app = await buildApp();
  const id = 'qa-conflict-' + randomUUID();
  const password = randomUUID();
  const email = id + '@example.invalid';
  const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  try {
    await prisma.user.create({ data: { id, email, emailVerified: true, settings: { author: true } } });
    await prisma.account.create({ data: { userId: id, accountId: id, providerId: 'credential',
      password: await (await auth.$context).password.hash(password) } });
    const project = await prisma.project.create({ data: { name: 'QA', ownerId: id } });
    const chapter = await prisma.chapter.create({ data: { projectId: project.id, title: 'QA', content: doc('initial') } });
    const login = await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin }, payload: { email, password } });
    assert.equal(login.statusCode, 200);
    const headers = { origin, cookie: login.cookies.map(c => c.name + '=' + c.value).join('; ') };
    const path = '/api/projects/' + project.id + '/chapters/' + chapter.id;
    const get = async () => (await app.inject({ method: 'GET', url: path, headers })).json().chapter;
    const version = (await get()).contentVersion;
    assert(version);
    const patch = (text: string, token = version) => app.inject({ method: 'PATCH', url: path + '/content', headers,
      payload: { content: doc(text), expectedContentVersion: token, wordCount: 1 } });
    const texts = ['alpha', 'beta'];
    const results = await Promise.all(texts.map(text => patch(text)));
    assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
    const success = results.findIndex(r => r.statusCode === 200);
    const current = await get();
    assert.deepEqual(current.content, doc(texts[success]!));
    assert.equal(current.contentVersion, results[success]!.json().chapter.contentVersion);
    const rejected = results[1-success]!.json();
    assert.equal(rejected.code, 'CHAPTER_CONTENT_CONFLICT');
    assert.equal((await patch(texts[1-success]!)).json().details.revisionId, rejected.details.revisionId);
    const copies = (await app.inject({ method: 'GET', url: path + '/conflict-copies', headers })).json().copies;
    assert.equal(copies.length, 1);
    const read = await app.inject({ method: 'GET', url: path + '/revisions/' + copies[0].id, headers });
    assert.deepEqual(read.json().revision.content, doc(texts[1-success]!));
    assert.equal((await patch(texts[success]!)).statusCode, 200);
    assert.equal((await patch('new text', current.contentVersion)).statusCode, 200);
    assert.deepEqual((await get()).content, doc('new text'));
  } finally {
    await app.close();
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
  }
});
