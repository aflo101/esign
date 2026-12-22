// Stage 1 of per-account access: give every user their own account and stamp every
// document with its owner's account (accountId + GSI2). DRY RUN unless --apply.
//   node scripts/backfill-accounts.js --table T [--plan free] [--apply]
//
// Users: a unique existing accountId is kept; a missing or SHARED one is replaced by a new
// acct_<uuid> (shared ids are split, matching today's per-email isolation — warned loudly).
// ACCT#<id> META is created if missing. Role 'sender'/'admin'/missing -> 'owner'; an
// existing 'owner'/'member' is never changed. Docs: DOC META items with an ownerEmail get
// accountId, GSI2PK=ACCT#<id>, GSI2SK=createdAt; unowned docs are skipped (run
// backfill-owners.js first). Every write is conditional, so a re-run changes nothing and
// a concurrent edit is never clobbered (it is reported; re-run to pick it up).
//
// Rollout: dry run -> --apply -> deploy -> --apply again (stamps docs that old code
// created between the first run and the deploy).
import crypto from 'node:crypto';
import { ScanCommand, UpdateCommand, PutCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { parseArgs, ddbDoc } from './_args.js';

const o = parseArgs(['table']);
const plan = o.plan === undefined ? 'free' : o.plan;
if (typeof plan !== 'string' || !plan) { console.error('--plan needs a value'); process.exit(2); }
const T = o.table, apply = !!o.apply, db = ddbDoc();
const LEGACY_ROLES = new Set(['sender', 'admin']);
const isCond = (e) => e?.name === 'ConditionalCheckFailedException';
const norm = (e) => String(e ?? '').trim().toLowerCase();

// --- 1. one scan: every user, account and document META item -------------------------
const users = [], accounts = new Set(), docs = [];
let startKey;
do {
  const r = await db.send(new ScanCommand({
    TableName: T, ExclusiveStartKey: startKey, ConsistentRead: true,
    FilterExpression: 'SK = :m AND (begins_with(PK, :u) OR begins_with(PK, :a) OR begins_with(PK, :d))',
    ExpressionAttributeValues: { ':m': 'META', ':u': 'USER#', ':a': 'ACCT#', ':d': 'DOC#' },
  }));
  for (const it of r.Items || []) {
    if (it.PK.startsWith('USER#')) users.push(it);
    else if (it.PK.startsWith('ACCT#')) accounts.add(it.PK.slice(5));
    else docs.push(it);
  }
  startKey = r.LastEvaluatedKey;
} while (startKey);

// --- 2. decide every user's account before touching anything --------------------------
const holders = new Map(); // existing accountId -> [emails]
for (const u of users) {
  if (!u.accountId) continue;
  holders.set(u.accountId, [...(holders.get(u.accountId) || []), u.PK.slice(5)]);
}
for (const [id, emails] of holders) {
  if (emails.length > 1) console.warn(`WARNING shared accountId ${id} used by ${emails.join(', ')} — splitting: each gets a new account and they will NOT see each other's documents (same as today's per-email isolation).`);
}

const acctOf = new Map(); // email -> post-backfill accountId
let acctCreated = 0, usersUpdated = 0, conflicts = 0;
const skippedUsers = new Set();
for (const u of users) {
  const email = u.PK.slice(5);
  const keep = u.accountId && holders.get(u.accountId).length === 1;
  const id = keep ? u.accountId : `acct_${crypto.randomUUID()}`;
  acctOf.set(email, id);
  const role = (!u.role || LEGACY_ROLES.has(u.role)) ? 'owner' : u.role;
  const needAcct = !accounts.has(id);
  const needUser = id !== u.accountId || role !== u.role;
  if (!needAcct && !needUser) continue;

  const what = [needAcct && `create ACCT#${id} (${u.name || email}, ${plan})`,
    id !== u.accountId && `accountId ${u.accountId ?? '-'} -> ${id}`,
    role !== u.role && `role ${u.role ?? '-'} -> ${role}`].filter(Boolean).join('; ');
  console.log(`${apply ? 'USER' : 'would update user'} ${email}: ${what}`);
  if (!apply) { acctCreated += needAcct; usersUpdated += needUser; continue; }

  const acctPut = {
    TableName: T, ConditionExpression: 'attribute_not_exists(PK)',
    Item: { PK: `ACCT#${id}`, SK: 'META', entity: 'account', id, name: u.name || email, plan, createdAt: new Date().toISOString() },
  };
  // Guard on the values we read, so a concurrent seed-user / app change isn't clobbered.
  const userUpd = {
    TableName: T, Key: { PK: u.PK, SK: 'META' },
    UpdateExpression: 'SET accountId = :id, #r = :role',
    ConditionExpression: [
      'attribute_exists(PK)',
      u.accountId ? 'accountId = :oldA' : '(attribute_not_exists(accountId) OR accountId = :null)',
      u.role ? '#r = :oldR' : '(attribute_not_exists(#r) OR #r = :null)',
    ].join(' AND '),
    ExpressionAttributeNames: { '#r': 'role' },
    ExpressionAttributeValues: {
      ':id': id, ':role': role,
      ...(u.accountId ? { ':oldA': u.accountId } : {}), ...(u.role ? { ':oldR': u.role } : {}),
      ...(!u.accountId || !u.role ? { ':null': null } : {}),
    },
  };

  // Account first, so a user never points at a missing account. Not a transaction:
  // DynamoDB Local (dynalite) has no TransactWriteItems, and the order makes it unneeded.
  let made = false;
  if (needAcct) {
    try { await db.send(new PutCommand(acctPut)); acctCreated++; made = true; }
    catch (e) { if (!isCond(e)) throw e; } // created meanwhile: it exists, which is all we need
  }
  if (!needUser) continue;
  try {
    await db.send(new UpdateCommand(userUpd)); usersUpdated++;
  } catch (e) {
    if (!isCond(e)) throw e;
    conflicts++;
    acctOf.delete(email); // don't stamp this user's docs with an id they may not have
    skippedUsers.add(email);
    // A fresh acct_<uuid> nobody points at would be an orphan: take it back.
    if (made && id !== u.accountId) {
      await db.send(new DeleteCommand({ TableName: T, Key: { PK: `ACCT#${id}`, SK: 'META' } }));
      acctCreated--;
    }
    console.warn(`SKIP user ${email}: changed concurrently — re-run.`);
  }
}

// --- 3. stamp document META items with their owner's account ---------------------------
let stamped = 0, alreadyDone = 0, noOwner = 0, unknownOwner = 0;
for (const d of docs) {
  if (!d.ownerEmail) { noOwner++; continue; }
  const owner = norm(d.ownerEmail);
  const id = acctOf.get(owner);
  if (skippedUsers.has(owner)) { conflicts++; console.warn(`SKIP ${d.PK}: owner ${owner} was skipped above — re-run.`); continue; }
  if (!id) { unknownOwner++; console.warn(`SKIP ${d.PK}: owner ${owner} has no USER item.`); continue; }
  const sk = d.createdAt || new Date(0).toISOString();
  if (d.accountId === id && d.GSI2PK === `ACCT#${id}` && d.GSI2SK === sk) { alreadyDone++; continue; }
  console.log(`${apply ? 'STAMP' : 'would stamp'} ${d.PK} (${d.filename || '?'}, ${owner}) accountId ${d.accountId ?? '-'} -> ${id}`);
  if (!apply) { stamped++; continue; }
  try {
    await db.send(new UpdateCommand({
      TableName: T, Key: { PK: d.PK, SK: 'META' },
      UpdateExpression: 'SET accountId = :a, GSI2PK = :g, GSI2SK = :c',
      ConditionExpression: 'ownerEmail = :o',
      ExpressionAttributeValues: { ':a': id, ':g': `ACCT#${id}`, ':c': sk, ':o': d.ownerEmail },
    }));
    stamped++;
  } catch (e) {
    if (!isCond(e)) throw e;
    conflicts++;
    console.warn(`SKIP ${d.PK}: ownerEmail changed concurrently — re-run.`);
  }
}

const v = apply ? '' : 'would be ';
console.log(`${users.length} users, ${docs.length} docs scanned. Accounts ${v}created: ${acctCreated}; users ${v}updated: ${usersUpdated}; `
  + `docs ${v}stamped: ${stamped}; docs already done: ${alreadyDone}; docs skipped (no owner — run backfill-owners.js first): ${noOwner}; `
  + `docs skipped (owner unknown): ${unknownOwner}${conflicts ? `; concurrent conflicts: ${conflicts} (re-run)` : ''}.`
  + (apply ? '' : ' Dry run — pass --apply to write.'));
