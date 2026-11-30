import assert from "node:assert/strict";
import test from "node:test";
import { ExtensionTickets } from "./extensionTickets.js";
import {
  accessFailure,
  connectionState,
  verifiedMeta,
} from "./connectionState.js";

test("extension tickets bind user, site and origin; expiry, replacement and replay reject", () => {
  let now = Date.now();
  const tickets = new ExtensionTickets(() => now),
    origin = "http://127.0.0.1:5173";
  assert.throws(() => tickets.issue("u1", "boosty", "https://evil.test"));
  const first = tickets.issue("u1", "boosty", origin);
  assert.throws(() => tickets.consume(first.ticket, "u2", "boosty", origin));
  assert.throws(() => tickets.consume(first.ticket, "u1", "wattpad", origin));
  assert.throws(() =>
    tickets.consume(first.ticket, "u1", "boosty", "http://localhost:5173"),
  );
  tickets.consume(first.ticket, "u1", "boosty", origin);
  assert.throws(() => tickets.consume(first.ticket, "u1", "boosty", origin));
  const old = tickets.issue("u1", "boosty", origin),
    fresh = tickets.issue("u1", "boosty", origin);
  assert.throws(() => tickets.consume(old.ticket, "u1", "boosty", origin));
  now += 300_001;
  assert.throws(() => tickets.consume(fresh.ticket, "u1", "boosty", origin));
});
test("saved/corrupt/expired/captcha credentials never report confirmed access", () => {
  assert.equal(connectionState({}).state, "saved");
  assert.equal(
    connectionState(verifiedMeta({}, "2000-01-01")).state,
    "needs_login",
  );
  assert.equal(
    accessFailure(new Error("Ключ площадки повреждён")).state,
    "needs_login",
  );
  assert.equal(accessFailure(new Error("captcha")).state, "needs_browser");
  assert.equal(accessFailure(new Error("upstream 500")).state, "error");
  assert.equal(connectionState(verifiedMeta({})).state, "valid");
});

test('production tickets bind the exact trusted origin and cannot be consumed from another site', () => {
 const tickets=new ExtensionTickets();
 for(const origin of ['https://openwritter.app','https://www.openwritter.app']){
  const request=tickets.issue('qa-release-user','boosty',origin);
  assert.throws(()=>tickets.consume(request.ticket,'qa-release-user','boosty','https://evil.test'));
  tickets.consume(request.ticket,'qa-release-user','boosty',origin);
  assert.throws(()=>tickets.consume(request.ticket,'qa-release-user','boosty',origin));
 }
 assert.throws(()=>tickets.issue('qa-release-user','boosty','https://openwritter.app.evil.test'));
});
