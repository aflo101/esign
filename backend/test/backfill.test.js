// backfill-accounts.js and seed-user.js against a throwaway table in DynamoDB Local.
// A private table (not esign-dev): the backfill scans the whole table, and other test
// files write to esign-dev in parallel.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DynamoDBClient, DeleteTableCommand, waitUntilTableExists } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, ScanCommand, GetCommand } from '@aws-sdk/lib-dynamodb';

const run = promisify(execFile);
const cwd = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.env.DDB_ENDPOINT ? false : 'DDB_ENDPOINT unset — these tests need DynamoDB Local';
const TABLE = `esign-backfill-test-${crypto.randomBytes(4).toString('hex')}`;

let raw, client, created = false;
const node = (args, { ok = true } = {}) => run(process.execPath, args, { cwd, env: process.env })
  .then(r => ({ code: 0, ...r }), e => { if (ok) throw e; return { code: e.code, stdout: e.stdout, stderr: e.stderr }; });
const put = (Item) => raw.send(new PutCommand({ TableName: TABLE, Item }));
const get = async (PK, SK = 'META') => (await raw.send(new GetCommand({ TableName: TABLE, Key: { PK, SK }, ConsistentRead: true }))).Item;
async function scanAll() {
  const items = []; let ExclusiveStartKey;
  do {
    const r = await raw.send(new ScanCommand({ TableName: TABLE, ExclusiveStartKey, ConsistentRead: true }));
    items.push(...r.Items); ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items.sort((a, b) => (a.PK + '|' + a.SK).localeCompare(b.PK + '|' + b.SK));
}

before(async () => {
  if (skip) return;
  client = new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1', endpoint: process.env.DDB_ENDPOINT });
  raw = DynamoDBDocumentClient.from(client);
  await node(['scripts/create-local-table.js', '--table', TABLE]);
  created = true;
  // DynamoDB Local (dynalite) creates tables asynchronously: wait for ACTIVE.
  await waitUntilTableExists({ client, maxWaitTime: 30, minDelay: 1 }, { TableName: TABLE });
});
after(async () => {
  if (!created) return;
  await waitUntilTableExists({ client, maxWaitTime: 30, minDelay: 1 }, { TableName: TABLE }); // can't delete while CREATING
  await client.send(new DeleteTableCommand({ TableName: TABLE }));
});

const user = (email, extra) => ({ PK: `USER#${email}`, SK: 'META', entity: 'user', email, name: email.split('@')[0], disabled: false, createdAt: '2025-01-01T00:00:00.000Z', ...extra });
const doc = (id, ownerEmail, extra = {}) => {
  const createdAt = 'createdAt' in extra ? extra.createdAt : '2025-02-01T00:00:00.000Z'; // undefined = very old doc
  return {
    PK: `DOC#${id}`, SK: 'META', entity: 'document', id, filename: `${id}.pdf`, status: 'uploaded',
    ownerEmail, accountId: extra.accountId ?? null,
    ...(createdAt ? { createdAt } : {}),
    ...(ownerEmail ? { GSI1PK: `OWNER#${ownerEmail}`, GSI1SK: createdAt || new Date(0).toISOString() } : {}),
  };
};

test('backfill-accounts: dry run, apply, idempotent re-run', { skip }, async () => {
  await put(user('solo@t.invalid', { accountId: 'legacy-solo', role: 'sender' }));
  await put(user('a@t.invalid', { accountId: 'shared', role: 'admin' }));
  await put(user('b@t.invalid', { accountId: 'shared', role: 'member' }));
  await put(user('new@t.invalid', { disabled: true })); // no accountId, no role
  await put(doc('d1', 'solo@t.invalid', { accountId: 'legacy-solo' }));
  await put(doc('d2', 'a@t.invalid', { accountId: 'shared' }));
  await put(doc('d3', 'b@t.invalid', { accountId: 'shared', createdAt: undefined }));
  await put(doc('d4', 'new@t.invalid'));
  await put(doc('d5', null));                     // unowned
  await put(doc('d6', 'ghost@t.invalid'));        // owner has no USER item
  await put({ PK: 'DOC#d1', SK: 'EVT#0000000000001#000001#aa', entity: 'event', type: 'uploaded' });
  await put({ PK: 'DOC#d1', SK: 'FLD#0000#x', entity: 'field', type: 'signature' });

  // Dry run writes nothing.
  const before0 = await scanAll();
  const dry = await node(['scripts/backfill-accounts.js', '--table', TABLE]);
  assert.match(dry.stdout, /Dry run/);
  assert.match(dry.stderr, /shared accountId shared used by .*a@t\.invalid.*b@t\.invalid/);
  assert.match(dry.stdout, /Accounts would be created: 4; users would be updated: 4; docs would be stamped: 4; docs already done: 0; docs skipped \(no owner[^)]*\): 1; docs skipped \(owner unknown\): 1/);
  assert.deepEqual(await scanAll(), before0);

  // Apply.
  const ap = await node(['scripts/backfill-accounts.js', '--table', TABLE, '--apply']);
  assert.match(ap.stdout, /Accounts created: 4; users updated: 4; docs stamped: 4; docs already done: 0/);
  const solo = await get('USER#solo@t.invalid'), a = await get('USER#a@t.invalid'),
    b = await get('USER#b@t.invalid'), nu = await get('USER#new@t.invalid');
  assert.equal(solo.accountId, 'legacy-solo', 'unique legacy accountId kept');
  assert.equal(solo.role, 'owner', "'sender' -> owner");
  assert.equal(a.role, 'owner', "'admin' -> owner");
  assert.equal(b.role, 'member', 'existing member never changed');
  assert.equal(nu.role, 'owner');
  assert.equal(nu.disabled, true, 'disabled untouched');
  assert.equal(nu.createdAt, '2025-01-01T00:00:00.000Z');
  for (const u of [a, b, nu]) assert.match(u.accountId, /^acct_[0-9a-f-]{36}$/);
  assert.equal(new Set([solo, a, b, nu].map(u => u.accountId)).size, 4, 'shared id split; one account per user');

  const accts = (await scanAll()).filter(i => i.PK.startsWith('ACCT#'));
  assert.equal(accts.length, 4);
  for (const u of [solo, a, b, nu]) {
    const acct = await get(`ACCT#${u.accountId}`);
    assert.equal(acct.entity, 'account');
    assert.equal(acct.id, u.accountId);
    assert.equal(acct.name, u.name);
    assert.equal(acct.plan, 'free');
    assert.ok(acct.createdAt);
  }

  const expectDoc = async (id, u, createdAt = '2025-02-01T00:00:00.000Z') => {
    const d = await get(`DOC#${id}`);
    assert.equal(d.accountId, u.accountId, `${id} accountId`);
    assert.equal(d.GSI2PK, `ACCT#${u.accountId}`);
    assert.equal(d.GSI2SK, createdAt);
    assert.equal(d.GSI1PK, `OWNER#${u.email}`, 'GSI1 untouched');
    assert.equal(d.ownerEmail, u.email);
  };
  await expectDoc('d1', solo);
  await expectDoc('d2', a);
  await expectDoc('d3', b, new Date(0).toISOString());
  await expectDoc('d4', nu);
  const byKey = new Map(before0.map(i => [i.PK + '|' + i.SK, i]));
  for (const k of ['DOC#d5|META', 'DOC#d6|META', 'DOC#d1|EVT#0000000000001#000001#aa', 'DOC#d1|FLD#0000#x']) {
    const [PK, SK] = k.split('|');
    assert.deepEqual(await get(PK, SK), byKey.get(k), `${k} untouched`);
  }

  // Second apply changes nothing.
  const snap = await scanAll();
  const again = await node(['scripts/backfill-accounts.js', '--table', TABLE, '--apply']);
  assert.match(again.stdout, /Accounts created: 0; users updated: 0; docs stamped: 0; docs already done: 4/);
  assert.doesNotMatch(again.stderr, /shared accountId/);
  assert.deepEqual(await scanAll(), snap);

  // A doc created by old code after the run gets stamped by the next run — and only it.
  await put(doc('d7', 'a@t.invalid', { accountId: 'shared', createdAt: '2025-03-01T00:00:00.000Z' }));
  const third = await node(['scripts/backfill-accounts.js', '--table', TABLE, '--apply']);
  assert.match(third.stdout, /Accounts created: 0; users updated: 0; docs stamped: 1; docs already done: 4/);
  await expectDoc('d7', a, '2025-03-01T00:00:00.000Z');
});

test('seed-user: owner creates its account; member needs an existing one; idempotent', { skip }, async () => {
  const acct = `acct_seed_${crypto.randomBytes(3).toString('hex')}`;
  const seed = (args, opts) => node(['scripts/seed-user.js', '--table', TABLE, ...args], opts);

  const legacyRole = await seed(['--email', 'x@t.invalid', '--name', 'X', '--account', acct, '--role', 'sender'], { ok: false });
  assert.equal(legacyRole.code, 2);
  assert.match(legacyRole.stderr, /owner\|member/);

  const member = await seed(['--email', 'm@t.invalid', '--name', 'M', '--account', acct, '--role', 'member', '--apply'], { ok: false });
  assert.equal(member.code, 2);
  assert.match(member.stderr, /does not exist/);
  assert.equal(await get('USER#m@t.invalid'), undefined);

  const dry = await seed(['--email', 'Own@t.invalid', '--name', 'Own', '--account', acct, '--role', 'owner']);
  assert.match(dry.stdout, /CREATE ACCOUNT/);
  assert.equal(await get(`ACCT#${acct}`), undefined, 'dry run writes nothing');

  await seed(['--email', 'Own@t.invalid', '--name', 'Own', '--account', acct, '--role', 'owner', '--account-name', 'Ripple', '--apply']);
  const a = await get(`ACCT#${acct}`);
  assert.equal(a.name, 'Ripple');
  assert.equal(a.plan, 'free');
  const own = await get('USER#own@t.invalid');
  assert.equal(own.role, 'owner');
  assert.equal(own.accountId, acct);

  await seed(['--email', 'm@t.invalid', '--name', 'M', '--account', acct, '--role', 'member', '--apply']);
  assert.equal((await get('USER#m@t.invalid')).role, 'member');

  // Re-run keeps createdAt and disabled, and leaves the existing account alone.
  await put({ ...own, disabled: true });
  const rerun = await seed(['--email', 'own@t.invalid', '--name', 'Own2', '--account', acct, '--role', 'owner', '--account-name', 'Other', '--apply']);
  assert.doesNotMatch(rerun.stdout, /CREATE ACCOUNT/);
  const own2 = await get('USER#own@t.invalid');
  assert.equal(own2.disabled, true);
  assert.equal(own2.createdAt, own.createdAt);
  assert.equal(own2.name, 'Own2');
  assert.deepEqual(await get(`ACCT#${acct}`), a);
});
