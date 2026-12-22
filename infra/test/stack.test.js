import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { EsignStack } from '../lib/esign-stack.js';

// Logical ID of the prod table as deployed before staging/GSI2. It must never change:
// a new logical ID means CloudFormation creates a new table and orphans the RETAIN one.
const PROD_TABLE_ID = 'TableCD117FA1';

const common = {
  env: { account: '157861504221', region: 'us-east-1' },
  zoneName: 'rippleconsultingservices.com',
  hostedZoneId: 'Z09922683660ADI0CXUK8',
  sesFrom: 'esign@rippleconsultingservices.com',
  sesReplyTo: 'esign@rippleconsultingservices.com',
  senderName: 'Alex Flores',
  configurationSet: 'esign-events',
};

let tmp, prod, staging;

before(() => {
  // Synth without a built frontend: any dir with an index.html will do for the asset.
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'esign-fe-'));
  fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html>');
  // Same app as bin/app.js; both stacks must exist before the first synth.
  const app = new App();
  const p = new EsignStack(app, 'EsignStack', {
    ...common,
    domainName: 'esign.rippleconsultingservices.com',
    legacySenderEmail: 'aflores@miltonindustries.com',
    frontendAssetPath: tmp,
  });
  const s = new EsignStack(app, 'EsignStagingStack', {
    ...common,
    stage: 'staging',
    domainName: 'esign-staging.rippleconsultingservices.com',
    frontendAssetPath: tmp,
  });
  prod = Template.fromStack(p);
  staging = Template.fromStack(s);
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const tableOf = (t) => {
  const tables = Object.entries(t.findResources('AWS::DynamoDB::Table'));
  assert.equal(tables.length, 1);
  return tables[0];
};
const envOf = (t) => {
  const fns = Object.values(t.findResources('AWS::Lambda::Function', {
    Properties: { Handler: 'src/handler.handler' },
  }));
  assert.equal(fns.length, 1);
  return fns[0].Properties.Environment.Variables;
};

for (const [name, get] of [['prod', () => prod], ['staging', () => staging]]) {
  test(`${name}: table has GSI1 and GSI2 with the right keys`, () => {
    const gsi = (n) => ({
      IndexName: `GSI${n}`,
      KeySchema: [
        { AttributeName: `GSI${n}PK`, KeyType: 'HASH' },
        { AttributeName: `GSI${n}SK`, KeyType: 'RANGE' },
      ],
      Projection: { ProjectionType: 'ALL' },
    });
    get().hasResourceProperties('AWS::DynamoDB::Table', {
      GlobalSecondaryIndexes: [gsi(1), gsi(2)],
      AttributeDefinitions: Match.arrayWith(['GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK']
        .map((AttributeName) => ({ AttributeName, AttributeType: 'S' }))),
    });
  });
}

test('prod: table logical ID unchanged', () => {
  assert.equal(tableOf(prod)[0], PROD_TABLE_ID);
});

test('prod: table is RETAIN, deletion-protected, PITR', () => {
  const [, table] = tableOf(prod);
  assert.equal(table.DeletionPolicy, 'Retain');
  assert.equal(table.UpdateReplacePolicy, 'Retain');
  assert.equal(table.Properties.DeletionProtectionEnabled, true);
  assert.deepEqual(table.Properties.PointInTimeRecoverySpecification, { PointInTimeRecoveryEnabled: true });
});

test('staging: table is disposable', () => {
  const [, table] = tableOf(staging);
  assert.equal(table.DeletionPolicy, 'Delete');
  assert.notEqual(table.Properties.DeletionProtectionEnabled, true);
});

test('prod: docs bucket RETAIN; staging: DESTROY + auto-delete', () => {
  const docs = (t) => Object.entries(t.findResources('AWS::S3::Bucket', {
    Properties: { VersioningConfiguration: { Status: 'Enabled' } },
  }));
  const [[, p]] = docs(prod);
  assert.equal(p.DeletionPolicy, 'Retain');
  const [[sId, s]] = docs(staging);
  assert.equal(s.DeletionPolicy, 'Delete');
  staging.hasResourceProperties('Custom::S3AutoDeleteObjects', { BucketName: { Ref: sId } });
});

test('prod: Lambda env keeps legacy sender and /esign/ params', () => {
  const env = envOf(prod);
  assert.equal(env.LEGACY_SENDER_EMAIL, 'aflores@miltonindustries.com');
  assert.equal(env.JWT_SECRET_PARAM, '/esign/jwt-secret');
  assert.equal(env.SENDER_PASSWORD_PARAM, '/esign/sender-password');
  assert.equal(env.ORIGIN_SECRET_PARAM, '/esign/origin-secret');
  prod.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'src/handler.handler', ReservedConcurrentExecutions: 20,
  });
});

test('staging: Lambda env uses /esign-staging/ params and no legacy sender', () => {
  const env = envOf(staging);
  assert.equal(env.LEGACY_SENDER_EMAIL, undefined);
  assert.equal(env.SENDER_PASSWORD_PARAM, undefined);
  assert.equal(env.JWT_SECRET_PARAM, '/esign-staging/jwt-secret');
  assert.equal(env.ORIGIN_SECRET_PARAM, '/esign-staging/origin-secret');
  staging.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'src/handler.handler', ReservedConcurrentExecutions: 5,
  });
  // No grant on a sender-password param that staging never creates.
  assert.doesNotMatch(JSON.stringify(staging.toJSON()), /sender-password|\/esign\//);
});
