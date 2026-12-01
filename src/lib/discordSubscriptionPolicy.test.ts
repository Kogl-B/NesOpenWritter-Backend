import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeExternal, discordRoles, roleMapSchema, rolePlan, readDiscordToken } from './discordSubscriptionPolicy.js';
const role = '1352386284986962044';
test('only verified string role IDs grant the highest configured tier', () => {
  const map = roleMapSchema.parse([{ roleId: role, plan: 'hobby' }, { roleId: '1352386284986962045', plan: 'pro' }]);
  assert.equal(rolePlan([role, '1352386284986962045'], map), 'pro');
  assert.equal(rolePlan([], map), null);
  assert.equal(roleMapSchema.safeParse([...map, map[0]]).success, false);
  assert.equal(discordRoles({ roles: [Number(role)] }, role), null);
  assert.equal(discordRoles({ roles: [role], user: { id: '1352386284986962045' } }, role), null);
  assert.deepEqual(discordRoles({ roles: [role] }, role), [role]);
});
test('external access expires, respects configuration changes and never invents scope', () => {
  const now = new Date(), cfg = { enabled: true, revision: 1 };
  const link = { status: 'stale', plan: 'pro', configRevision: 1, validUntil: new Date(+now + 1000) };
  assert.equal(activeExternal(link, cfg, now), true);
  assert.equal(activeExternal(link, cfg, new Date(+now + 1000)), false);
  assert.equal(activeExternal(link, { ...cfg, enabled: false }, now), false);
  assert.equal(activeExternal(link, { ...cfg, revision: 2 }, now), false);
  assert.throws(() => readDiscordToken({ access_token: 'a', refresh_token: 'r', token_type: 'Bearer', expires_in: 60, scope: 'identify' }));
  const first = readDiscordToken({ access_token: 'a', refresh_token: 'r', token_type: 'Bearer', expires_in: 60, scope: 'identify guilds.members.read' }, 1000);
  assert.equal(readDiscordToken({ access_token: 'b', token_type: 'Bearer', expires_in: 60 }, 2000, first).refreshToken, 'r');
});
