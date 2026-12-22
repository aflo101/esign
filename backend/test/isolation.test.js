// Account isolation (stage 1): access is decided by ACCOUNT, never by sender email or by
// anything the client sends. Teammates in one account share its documents; a user in any
// other account gets the same 404 as for a document that doesn't exist.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { boot } from './_helper.js';

let t, X, Y, owner, member, other, tokOwner, tokMember, tokOther, docX;

before(async () => {
  t = await boot();
  X = await t.makeAccount({ name: 'Account X' });
  Y = await t.makeAccount({ name: 'Account Y' });
  owner = await t.makeUser({ name: 'Owner X', tag: 'ox', accountId: X, role: 'owner' });
  member = await t.makeUser({ name: 'Member X', tag: 'mx', accountId: X, role: 'member' });
  other = await t.makeUser({ name: 'Owner Y', tag: 'oy', accountId: Y, role: 'owner' });
  [tokOwner, tokMember, tokOther] = await Promise.all([owner, member, other].map(u => t.signJwt(u)));
  docX = await t.makeDoc(owner);
});
after(async () => { await t.cleanup(); });

const docRoutes = (id) => [
  ['GET', `/documents/${id}`],
  ['GET', `/documents/${id}/pdf`],
  ['GET', `/documents/${id}/fields`],
  ['PUT', `/documents/${id}/fields`, { fields: [] }],
  ['POST', `/documents/${id}/send`, { signer_email: 'x@test.invalid' }],
  ['GET', `/documents/${id}/evidence`],
  ['GET', `/documents/${id}/signed`],
  ['POST', `/documents/${id}/revoke`, {}],
];

async function assertLockedOut(id, opts, who) {
  for (const [m, p, body] of docRoutes(id)) {
    const r = await t.call(m, p, { ...opts, body });
    assert.equal(r.status, 404, `${who} ${m} ${p} -> ${r.status}`);
    assert.deepEqual(r.body, { error: 'not found' }, `${who} ${m} ${p}: body must match a missing doc`);
  }
}

test('another account gets 404 on every document route, identical to a missing doc', async () => {
  await assertLockedOut(docX, { auth: tokOther }, 'account Y');
  const missing = await t.call('GET', `/documents/${crypto.randomUUID()}`, { auth: tokOther });
  assert.deepEqual(missing.body, { error: 'not found' });
  // The owner still has it, untouched by the attempts.
  const r = await t.call('GET', `/documents/${docX}`, { auth: tokOwner });
  assert.equal(r.status, 200); assert.equal(r.body.status, 'uploaded');
});

test('API key of a user in another account is equally blocked', async () => {
  const key = 'esk_' + crypto.randomBytes(32).toString('base64url');
  await t.repo.putApiKey({ key, email: other.email, label: 't' });
  t.track(`APIKEY#${crypto.createHash('sha256').update(key).digest('hex')}`);
  await assertLockedOut(docX, { headers: { 'x-api-key': key } }, 'account Y api key');
});

test('a member of the same account can open the owner\'s document', async () => {
  const r = await t.call('GET', `/documents/${docX}`, { auth: tokMember });
  assert.equal(r.status, 200);
  assert.equal((await t.call('GET', `/documents/${docX}/fields`, { auth: tokMember })).status, 200);
});

test('the list shows the whole account and nothing from other accounts', async () => {
  const dMember = await t.makeDoc(member);
  const dOther = await t.makeDoc(other);
  const asOwner = (await t.call('GET', '/documents', { auth: tokOwner })).body.documents.map(d => d.id);
  const asMember = (await t.call('GET', '/documents', { auth: tokMember })).body.documents.map(d => d.id);
  const asOther = (await t.call('GET', '/documents', { auth: tokOther })).body.documents.map(d => d.id);
  for (const ids of [asOwner, asMember]) {
    assert.ok(ids.includes(docX) && ids.includes(dMember));
    assert.ok(!ids.includes(dOther));
  }
  assert.deepEqual(asOther, [dOther]);
  // No query parameter can widen the scope.
  const widened = await t.call('GET', `/documents?accountId=${X}&account=${X}&owner=${encodeURIComponent(owner.email)}`, { auth: tokOther });
  assert.deepEqual(widened.body.documents.map(d => d.id), [dOther]);
});

test('the account comes from the user record, not the session token\'s acct claim', async () => {
  const { default: jwt } = await import('jsonwebtoken');
  const forged = jwt.sign({ role: 'sender', sub: other.email, name: other.name, acct: X }, 'test-secret', { expiresIn: '1h' });
  assert.equal((await t.call('GET', `/documents/${docX}`, { auth: forged })).status, 404);
  const list = await t.call('GET', '/documents', { auth: forged });
  assert.ok(!list.body.documents.some(d => d.id === docX));
});

test('a body accountId on upload is ignored: the doc lands in the uploader\'s account', async () => {
  const id = crypto.randomUUID();
  t.track(`DOC#${id}`);
  const r = await t.call('POST', `/documents/${id}/complete`, {
    auth: tokOther, body: { filename: 'x.pdf', accountId: X, account_id: X, ownerEmail: owner.email },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await t.call('GET', `/documents/${id}`, { auth: tokOwner })).status, 404);
  assert.equal((await t.call('GET', `/documents/${id}`, { auth: tokOther })).status, 200);
});

test('moving a user to another account cuts access on the very next request', async () => {
  const mover = await t.makeUser({ name: 'Mover', tag: 'mv', accountId: X, role: 'member' });
  const tok = await t.signJwt(mover);
  assert.equal((await t.call('GET', `/documents/${docX}`, { auth: tok })).status, 200);
  await t.repo.putUser({ email: mover.email, name: mover.name, accountId: Y, role: 'member' });
  assert.equal((await t.call('GET', `/documents/${docX}`, { auth: tok })).status, 404);
});

test('records without an accountId match nothing (pre-backfill state stays locked)', async () => {
  // A user with no account sees nothing, even a doc that also has no account.
  const loose = t.email('noacct');
  await t.raw.send(new PutCommand({ TableName: t.TABLE, Item: {
    PK: `USER#${loose}`, SK: 'META', entity: 'user', email: loose, name: 'No Account', role: 'sender', disabled: false,
  } }));
  t.track(`USER#${loose}`);
  const tok = await t.signJwt({ email: loose, name: 'No Account' });
  const unstamped = await t.makeDoc({ email: loose, accountId: null });
  assert.equal((await t.call('GET', `/documents/${unstamped}`, { auth: tok })).status, 404);
  assert.deepEqual((await t.call('GET', '/documents', { auth: tok })).body.documents, []);
  // And an account holder can't reach an unstamped doc either.
  assert.equal((await t.call('GET', `/documents/${unstamped}`, { auth: tokOwner })).status, 404);
});

test('/auth/me reports account and role; legacy "sender" role reads as owner', async () => {
  const me = await t.call('GET', '/auth/me', { auth: tokMember });
  assert.deepEqual(me.body, { email: member.email, name: member.name, accountId: X, role: 'member' });
  const legacy = t.email('legacyrole');
  await t.raw.send(new PutCommand({ TableName: t.TABLE, Item: {
    PK: `USER#${legacy}`, SK: 'META', entity: 'user', email: legacy, name: 'Legacy', accountId: Y, role: 'sender', disabled: false,
  } }));
  t.track(`USER#${legacy}`);
  const r = await t.call('GET', '/auth/me', { auth: await t.signJwt({ email: legacy, name: 'Legacy', accountId: Y }) });
  assert.equal(r.body.role, 'owner');
});

test('putUser refuses roles other than owner|member', async () => {
  await assert.rejects(t.repo.putUser({ email: t.email('bad'), name: 'Bad', accountId: X, role: 'admin' }), /role/);
});
