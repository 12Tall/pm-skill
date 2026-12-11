import assert from 'node:assert/strict';
import { assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import { expertRequestDigest } from '../src/expert-use.js';
import { run as runUxCli } from '../src/ux-cli.js';
import * as api from '../src/ux-task.js';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const cliPath = fileURLToPath(new URL('../src/ux-cli.js', import.meta.url));
const sourcePath = fileURLToPath(new URL('../docs/sources/ux-expert-v2.1.0.md', import.meta.url));
const EXPECTED_CATALOG = {
  revision: 1,
  entries: [
    {id: 'UX-CORE', version: '2.1.0', sha256: '3ecfed219b1a6296759689f92c5e7285984dfdafc45af4ed003ad36bca99aecb', utf16Units: 2056},
    {id: 'UX-EVIDENCE', version: '2.1.0', sha256: 'bd5562b5159dbce08896d634a3b70d39d30a406a0fd869d761de6c0c7194adc8', utf16Units: 342},
    {id: 'UX-RESEARCH', version: '2.1.0', sha256: '8f7dd491b4c25e5eb8460c0fecfc38a7d28e7c748df7a45b3d5dcb8d3a6333e4', utf16Units: 427},
    {id: 'UX-INTERACTION', version: '2.1.0', sha256: 'a1748d25866435a0a943b193b3dec6fc3d18eec6da12ea71262612e18ea02aa9', utf16Units: 427},
    {id: 'UX-SYSTEM', version: '2.1.0', sha256: 'd2b0cfa402315c31804d09a7b97dfa2a7d1c42a21923685413fd731070f63450', utf16Units: 503},
    {id: 'UX-DESKTOP', version: '2.1.0', sha256: '044d3989dd6f8c6e8a573a9f7ec2fda1419df09751da25800465ec4c27e57323', utf16Units: 174},
    {id: 'UX-WEB', version: '2.1.0', sha256: 'a288b54519f06d26c23b222a94ba4ddd20612ea1f9991be01dbec48070b6a1c2', utf16Units: 91},
    {id: 'UX-MOBILE', version: '2.1.0', sha256: 'cf0215bb8179c0786276ae1621d9beacce05403240503b00a82fd26df6cb6e1f', utf16Units: 71},
    {id: 'UX-HMI', version: '2.1.0', sha256: 'ec2e86cc21b7a393a0a95b7a340e0721922191cd32ea32ec166437c8cba4ceb4', utf16Units: 191},
    {id: 'UX-ACCESSIBILITY', version: '2.1.0', sha256: 'f80b26b73eb4b584592668ebafd46911c83ebbad061825a3afaa83497f164a45', utf16Units: 496},
    {id: 'UX-TEMPLATES', version: '2.1.0', sha256: '80d7e33848b18d27826e761a4d804a81febb701bcd18938339fd228c12d5d7cd', utf16Units: 778},
    {id: 'UX-AUTOMATION', version: '2.1.0', sha256: 'ae0a78f5eb4f829c3e2700c1198390049e7d484f57eeb026b1ce2ec963d07a8d', utf16Units: 764},
  ],
};
const RANGES = new Map([
  ['UX-CORE', [[12, 20], [36, 50], [67, 80]]],
  ['UX-EVIDENCE', [[118, 120], [127, 127]]],
  ['UX-RESEARCH', [[59, 65]]],
  ['UX-INTERACTION', [[82, 89]]],
  ['UX-SYSTEM', [[91, 98]]],
  ['UX-DESKTOP', [[100, 102]]],
  ['UX-WEB', [[103, 104]]],
  ['UX-MOBILE', [[105, 106]]],
  ['UX-HMI', [[107, 108]]],
  ['UX-ACCESSIBILITY', [[110, 116]]],
  ['UX-TEMPLATES', [[158, 181]]],
  ['UX-AUTOMATION', [[129, 137]]],
]);

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pm-ux-task-'));
  t.after(() => rmSync(directory, {recursive: true, force: true, maxRetries: 5}));
  return directory;
}

function clone(value) {
  return structuredClone(value);
}

function entry(id) {
  const metadata = EXPECTED_CATALOG.entries.find((item) => item.id === id);
  assert.ok(metadata);
  return {...metadata, reason: `SYNTHETIC reason for ${id}`};
}

function makeRequest({
  ids = ['UX-CORE', 'UX-EVIDENCE', 'UX-INTERACTION', 'UX-WEB'],
  externalActions = [],
  independence = false,
  mode = 'design',
  depth = 'standard',
  catalogRevision = 1,
} = {}) {
  const entries = ids.map(entry);
  return {
    contract: 'pm.expert-use',
    contractVersion: 1,
    role: 'ux-expert',
    requestId: 'SYNTHETIC.REQUEST',
    requestRevision: 1,
    taskId: 'SYNTHETIC.TASK',
    attemptId: 'SYNTHETIC.ATTEMPT',
    source: {kind: 'verbatim', reference: 'SYNTHETIC request', reconciled: true},
    requirementIds: ['SYNTHETIC.R1'],
    goal: 'SYNTHETIC UX advice',
    nonGoals: ['SYNTHETIC no real model call'],
    acceptance: 'SYNTHETIC bounded result',
    reason: 'SYNTHETIC contract test',
    evidenceLimits: ['SYNTHETIC declarations only'],
    mode,
    depth,
    platforms: ['Web'],
    model: {provider: 'SYNTHETIC-provider', model: 'SYNTHETIC-model'},
    scope: {
      revision: 1,
      complete: true,
      readResources: ['synthetic:/input'],
      writeResources: ['synthetic:/output'],
      externalActions,
      outputResource: 'synthetic:/output',
      dataClass: 'synthetic',
      prohibitions: ['SYNTHETIC no network'],
    },
    runtimeRef: {
      baseRevision: 1,
      host: 'SYNTHETIC-host',
      expertProfileId: 'SYNTHETIC.PROFILE',
      expertProfileRevision: 1,
    },
    modules: {
      catalogRevision,
      contentBudgetUtf16: entries.reduce((sum, item) => sum + item.utf16Units, 0),
      entries,
    },
    budget: {toolTimeoutSeconds: 20, taskTimeoutSeconds: 100, cleanupSeconds: 0, attemptLimit: 1},
    independence: {required: independence, from: independence ? ['SYNTHETIC.IMPLEMENTER'] : []},
    requiredCapabilities: [],
  };
}

function bindingFor(request) {
  return {
    requestId: request.requestId,
    requestRevision: request.requestRevision,
    taskId: request.taskId,
    attemptId: request.attemptId,
    requestDigest: expertRequestDigest(request),
  };
}

function verified(name) {
  return {name, availability: 'supported', verification: 'passed', evidence: `SYNTHETIC ${name}`};
}

function catalogFor(request) {
  const selected = new Map(request.modules.entries.map((item) => [item.id, item]));
  return {
    revision: request.modules.catalogRevision,
    entries: EXPECTED_CATALOG.entries.map((item) => {
      const replacement = selected.get(item.id);
      return replacement
        ? {id: replacement.id, version: replacement.version, sha256: replacement.sha256, utf16Units: replacement.utf16Units}
        : {...item};
    }),
  };
}

function makeEnvelope(request = makeRequest(), environmentOverrides = {}) {
  const binding = bindingFor(request);
  const capabilities = [verified('expert.dispatch'), verified('expert.observe'), verified('expert.modules')];
  if (request.independence.required) capabilities.push(verified('expert.independent'));
  return {
    request,
    decision: {
      decisionId: 'SYNTHETIC.DECISION',
      choice: 'confirmed',
      binding: clone(binding),
      model: {...request.model},
      source: {origin: 'user', kind: 'verbatim', reference: 'SYNTHETIC confirmation', reconciled: true},
      executionAllowed: true,
      evidence: 'SYNTHETIC user evidence',
      revoked: false,
    },
    environment: {
      need: 'needed',
      scopeVerified: true,
      conflict: 'none',
      runtime: {
        revision: request.runtimeRef.baseRevision,
        state: 'confirmed',
        host: request.runtimeRef.host,
        evidence: 'SYNTHETIC runtime evidence',
      },
      profile: {
        contract: 'pm.expert-profile',
        contractVersion: 1,
        role: 'ux-expert',
        id: request.runtimeRef.expertProfileId,
        revision: request.runtimeRef.expertProfileRevision,
        state: 'confirmed',
        host: request.runtimeRef.host,
        provider: request.model.provider,
        model: request.model.model,
        evidence: 'SYNTHETIC profile evidence',
      },
      modelAvailability: {availability: 'supported', verification: 'passed', evidence: 'SYNTHETIC model evidence'},
      capabilities,
      independence: {prepared: true, evidence: 'SYNTHETIC independence evidence'},
      execution: {binding: clone(binding), state: 'unused'},
      catalog: catalogFor(request),
      ...environmentOverrides,
    },
  };
}

function makeResult(request, overrides = {}) {
  return {
    contract: 'pm.ux-result',
    version: 1,
    requestId: request.requestId,
    requestDigest: expertRequestDigest(request),
    mode: request.mode,
    depth: request.depth,
    independent: request.independence.required,
    covered: ['SYNTHETIC covered task'],
    notCovered: [],
    assumptions: [],
    findings: [],
    tests: [],
    userResearchPerformed: false,
    complianceClaimed: false,
    advice: 'needs_validation',
    limits: [],
    nextActions: [],
    ...overrides,
  };
}

function finding(overrides = {}) {
  return {
    id: 'SYNTHETIC.F1',
    requirementId: 'SYNTHETIC.R1',
    location: 'SYNTHETIC location',
    steps: ['SYNTHETIC step'],
    expected: 'SYNTHETIC expected',
    actual: 'SYNTHETIC actual',
    impact: 'SYNTHETIC impact',
    severity: 'medium',
    evidenceKind: 'static',
    evidence: 'SYNTHETIC evidence',
    recommendation: 'SYNTHETIC recommendation',
    acceptanceCheck: 'SYNTHETIC acceptance check',
    ...overrides,
  };
}

function uxTest(overrides = {}) {
  return {
    id: 'SYNTHETIC.T1',
    requirementId: 'SYNTHETIC.R1',
    description: 'SYNTHETIC test',
    result: 'not_run',
    evidence: null,
    ...overrides,
  };
}

function expectCode(code, operation) {
  assert.throws(operation, (error) => error instanceof Error && error.code === code);
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function moduleBody(id) {
  const lines = readFileSync(sourcePath, 'utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return RANGES.get(id).map(([first, last]) => lines.slice(first - 1, last).join('\n')).join('\n\n');
}

function toNullPrototype(value) {
  if (Array.isArray(value)) return value.map(toNullPrototype);
  if (value !== null && typeof value === 'object') {
    const result = Object.create(null);
    for (const [key, item] of Object.entries(value)) result[key] = toNullPrototype(item);
    return result;
  }
  return value;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

function runCli(args, cwd = repositoryRoot) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function parseLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, '');
  assert.equal(trimmed.split('\n').length, 1);
  return JSON.parse(trimmed);
}

test('exports exactly three APIs and returns the literal source-derived catalog in contract order', () => {
  assert.deepEqual(Object.keys(api).sort(), ['checkUxResult', 'prepareUxTask', 'uxCatalog']);
  const first = api.uxCatalog();
  const second = api.uxCatalog();
  assert.deepEqual(first, EXPECTED_CATALOG);
  assert.deepEqual(second, EXPECTED_CATALOG);
  assert.notEqual(first, second);
  assert.notEqual(first.entries, second.entries);
  first.entries[0].version = 'changed';
  assert.equal(second.entries[0].version, '2.1.0');
  assert.equal(createHash('sha256').update(readFileSync(sourcePath)).digest('hex'), 'ca1e1f07a62057925f01d581663732f5d85fda83ee585a8324f02636e1e14fef');
});

test('prepare is deterministic, orders selected modules by catalog, embeds canonical request data, and loads no unselected body', () => {
  const request = makeRequest({ids: ['UX-WEB', 'UX-INTERACTION', 'UX-EVIDENCE', 'UX-CORE']});
  const envelope = makeEnvelope(request);
  const before = clone(envelope);
  const first = api.prepareUxTask(envelope);
  const second = api.prepareUxTask(envelope);
  assert.deepEqual(first, second);
  assert.deepEqual(envelope, before);
  assert.deepEqual(first.moduleIds, ['UX-CORE', 'UX-EVIDENCE', 'UX-INTERACTION', 'UX-WEB']);
  assert.equal(first.requestDigest, expertRequestDigest(request));
  assert.equal(first.effects.length, 0);
  assert.equal(first.hostActionExecuted, false);
  assert.equal(first.productAccepted, false);
  assert.ok(first.prompt.includes(canonical(request)));
  assert.ok(first.prompt.includes(`实际 requestId: ${request.requestId}`));
  assert.ok(first.prompt.includes(`实际 requestDigest: ${expertRequestDigest(request)}`));
  assert.ok(first.prompt.includes('只提供 UX 建议'));
  assert.ok(first.prompt.includes('不再派子智能体'));
  assert.ok(first.prompt.includes('评分不启用'));
  let previous = -1;
  for (const id of first.moduleIds) {
    const marker = `## MODULE ${id}`;
    const position = first.prompt.indexOf(marker);
    assert.ok(position > previous, id);
    previous = position;
    assert.ok(first.prompt.includes(moduleBody(id)));
  }
  assert.equal(first.prompt.includes('## MODULE UX-MOBILE'), false);
  assert.equal(first.prompt.includes(moduleBody('UX-MOBILE')), false);
});

test('prepare prompt states every result consistency rule and request-specific permission value', () => {
  const consistencyRules = [
    'finding 或 test 的 requirementId 只能取自上述允许列表。',
    'observed=直接观察到的证据',
    'runtime=获准运行后的复现或产物',
    'static=静态检查所得、不能证明运行通过',
    'hypothesis=尚待验证的假设',
    '没有 ux.automation 时，finding.evidenceKind 不得为 runtime',
    '所有 test.result 只能为 not_run 且 evidence 必须为 null',
    '静态检查结论写入 finding 或 covered，不得写成 passed/failed 的 test',
    'test.result 为 passed 或 failed 时 evidence 必须为非 null Text',
    'test.result 为 not_run 时 evidence 必须为 null',
    'independent 必须与 request.independence.required 完全一致',
    '没有 ux.research 时 userResearchPerformed 必须为 false',
    'complianceClaimed 始终必须为 false',
    "存在 severity:'high' 的 finding、result:'failed' 或 result:'not_run' 的 test 时，advice 不得为 'pass'",
  ];

  for (const externalActions of [
    [],
    ['ux.automation'],
    ['ux.research'],
    ['ux.automation', 'ux.research'],
  ]) {
    for (const independence of [false, true]) {
      const request = makeRequest({externalActions, independence});
      request.requirementIds = ['SYNTHETIC.R2', 'SYNTHETIC.R1'];
      const envelope = makeEnvelope(request);
      const first = api.prepareUxTask(envelope);
      const second = api.prepareUxTask(envelope);
      const automationAllowed = externalActions.includes('ux.automation');
      const researchAllowed = externalActions.includes('ux.research');

      assert.equal(first.prompt, second.prompt);
      assert.ok(first.prompt.includes('- 本请求允许的 requirementId：["SYNTHETIC.R2","SYNTHETIC.R1"]。'));
      assert.ok(first.prompt.includes(`- 本请求 independent 必须填写：${independence}。`));
      assert.ok(first.prompt.includes(
        `- 本请求允许运行测试：${automationAllowed ? '是' : '否'}（scope.externalActions ${automationAllowed ? '含' : '不含'} ux.automation）。`,
      ));
      assert.ok(first.prompt.includes(
        `- 本请求允许用户研究：${researchAllowed ? '是' : '否'}（scope.externalActions ${researchAllowed ? '含' : '不含'} ux.research）。`,
      ));
      for (const rule of consistencyRules) assert.ok(first.prompt.includes(rule), rule);
      for (const id of ['UX-RESEARCH', 'UX-AUTOMATION']) {
        assert.equal(first.prompt.includes(`## MODULE ${id}`), false, id);
        assert.equal(first.prompt.includes(moduleBody(id)), false, id);
      }
    }
  }
});

test('source drift is MODULE_SOURCE_CHANGED after structure validation and before eligibility', async (t) => {
  const directory = temporaryDirectory(t);
  mkdirSync(join(directory, 'src'), {recursive: true});
  mkdirSync(join(directory, 'docs', 'sources'), {recursive: true});
  copyFileSync(join(repositoryRoot, 'src', 'ux-task.js'), join(directory, 'src', 'ux-task.js'));
  copyFileSync(join(repositoryRoot, 'src', 'expert-use.js'), join(directory, 'src', 'expert-use.js'));
  writeFileSync(join(directory, 'package.json'), JSON.stringify({type: 'module'}));
  writeFileSync(
    join(directory, 'docs', 'sources', 'ux-expert-v2.1.0.md'),
    `${readFileSync(sourcePath, 'utf8')}SYNTHETIC drift\n`,
  );
  const isolated = await import(`${pathToFileURL(join(directory, 'src', 'ux-task.js')).href}?case=source-drift`);
  expectCode('MODULE_SOURCE_CHANGED', () => isolated.uxCatalog());
  expectCode('INVALID_ARGUMENT', () => isolated.prepareUxTask({}));
  expectCode(
    'MODULE_SOURCE_CHANGED',
    () => isolated.prepareUxTask(makeEnvelope(makeRequest(), {need: 'unknown'})),
  );
});

test('prepare enforces closed accessor-safe envelope structure, eligibility reasons, and built-in module metadata', () => {
  let getterCalls = 0;
  const accessor = makeEnvelope();
  Object.defineProperty(accessor, 'request', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return makeRequest();
    },
  });
  expectCode('INVALID_ARGUMENT', () => api.prepareUxTask(accessor));
  assert.equal(getterCalls, 0);

  const notEligible = makeEnvelope(makeRequest(), {need: 'unknown'});
  assert.throws(
    () => api.prepareUxTask(notEligible),
    (error) => error?.code === 'NOT_ELIGIBLE' && error.reasons.includes('NEED_UNCONFIRMED'),
  );

  const changed = makeRequest();
  changed.modules.entries[0].sha256 = 'f'.repeat(64);
  const mismatch = makeEnvelope(changed);
  expectCode('MODULE_MISMATCH', () => api.prepareUxTask(mismatch));
});

test('check returns exact counts and detached PM/developer/QA handoffs while excluding hypotheses only from developer', () => {
  const request = makeRequest({externalActions: ['ux.automation', 'ux.research'], independence: true});
  const result = makeResult(request, {
    independent: true,
    assumptions: ['SYNTHETIC assumption'],
    notCovered: ['SYNTHETIC not covered'],
    limits: ['SYNTHETIC limit'],
    nextActions: ['SYNTHETIC next'],
    userResearchPerformed: true,
    advice: 'blocked',
    findings: [
      finding({id: 'SYNTHETIC.F1', severity: 'high', evidenceKind: 'static'}),
      finding({id: 'SYNTHETIC.F2', severity: 'low', evidenceKind: 'hypothesis'}),
      finding({id: 'SYNTHETIC.F3', severity: 'medium', evidenceKind: 'observed'}),
    ],
    tests: [
      uxTest({id: 'SYNTHETIC.T1', result: 'passed', evidence: 'SYNTHETIC pass'}),
      uxTest({id: 'SYNTHETIC.T2', result: 'failed', evidence: 'SYNTHETIC fail'}),
      uxTest({id: 'SYNTHETIC.T3', result: 'not_run', evidence: null}),
    ],
  });
  const before = clone(result);
  const checked = api.checkUxResult(request, result);
  assert.deepEqual(result, before);
  assert.deepEqual(checked.counts, {
    high: 1,
    medium: 1,
    low: 1,
    hypothesis: 1,
    testsPassed: 1,
    testsFailed: 1,
    testsNotRun: 1,
  });
  assert.deepEqual(checked.handoff.pm, {
    advice: 'blocked',
    assumptions: ['SYNTHETIC assumption'],
    notCovered: ['SYNTHETIC not covered'],
    limits: ['SYNTHETIC limit'],
    nextActions: ['SYNTHETIC next'],
  });
  assert.deepEqual(checked.handoff.developer.map((item) => item.findingId), ['SYNTHETIC.F1', 'SYNTHETIC.F3']);
  assert.deepEqual(checked.handoff.qa.checks.map((item) => item.findingId), ['SYNTHETIC.F1', 'SYNTHETIC.F2', 'SYNTHETIC.F3']);
  assert.deepEqual(checked.handoff.qa.tests, result.tests);
  assert.equal(checked.contentVerified, false);
  assert.deepEqual(checked.effects, []);
  assert.equal(checked.hostActionExecuted, false);
  assert.equal(checked.productAccepted, false);
  checked.handoff.pm.assumptions[0] = 'changed';
  checked.handoff.qa.checks[0].steps[0] = 'changed';
  assert.equal(result.assumptions[0], 'SYNTHETIC assumption');
  assert.equal(result.findings[0].steps[0], 'SYNTHETIC step');
});

test('check gathers, deduplicates, and raw-string sorts every applicable inconsistency reason', () => {
  const request = makeRequest({independence: true});
  const result = makeResult(request, {
    independent: false,
    userResearchPerformed: true,
    complianceClaimed: true,
    advice: 'pass',
    findings: [finding({
      id: 'SYNTHETIC.F.RUNTIME',
      requirementId: 'SYNTHETIC.R2',
      severity: 'high',
      evidenceKind: 'runtime',
    })],
    tests: [
      uxTest({id: 'SYNTHETIC.T.PASS', requirementId: 'SYNTHETIC.R2', result: 'passed', evidence: null}),
      uxTest({id: 'SYNTHETIC.T.NOTRUN', result: 'not_run', evidence: 'SYNTHETIC improper evidence'}),
    ],
  });
  const expected = [
    'COMPLIANCE_CLAIM',
    'INDEPENDENCE_MISSING',
    'NOT_RUN_WITH_EVIDENCE:SYNTHETIC.T.NOTRUN',
    'PASS_WITH_OPEN_ISSUES',
    'RESEARCH_NOT_ALLOWED',
    'RUNTIME_NOT_ALLOWED:SYNTHETIC.F.RUNTIME',
    'RUNTIME_NOT_ALLOWED:SYNTHETIC.T.PASS',
    'TEST_EVIDENCE_MISSING:SYNTHETIC.T.PASS',
    'UNKNOWN_REQUIREMENT:SYNTHETIC.R2',
  ].sort();
  assert.throws(
    () => api.checkUxResult(request, result),
    (error) => error?.code === 'INCONSISTENT_RESULT' && assert.deepEqual(error.reasons, expected) === undefined,
  );

  const ordinary = makeRequest();
  assert.throws(
    () => api.checkUxResult(ordinary, makeResult(ordinary, {independent: true})),
    (error) => error?.code === 'INCONSISTENT_RESULT' && assert.deepEqual(error.reasons, ['INDEPENDENCE_NOT_REQUESTED']) === undefined,
  );
});

test('check gives structural INVALID_ARGUMENT priority and STALE_RESULT priority over semantic inconsistency', () => {
  const request = makeRequest();
  const staleCases = [
    {requestId: 'SYNTHETIC.OTHER'},
    {requestDigest: '0'.repeat(64)},
    {mode: 'audit'},
    {depth: 'deep'},
  ];
  for (const patch of staleCases) {
    const result = makeResult(request, {...patch, complianceClaimed: true});
    expectCode('STALE_RESULT', () => api.checkUxResult(request, result));
  }

  const badRequest = makeRequest();
  badRequest.goal = ' padded ';
  expectCode('INVALID_ARGUMENT', () => api.checkUxResult(badRequest, makeResult(request)));

  const malformed = makeResult(request);
  malformed.covered = [];
  malformed.requestDigest = '0'.repeat(64);
  expectCode('INVALID_ARGUMENT', () => api.checkUxResult(request, malformed));
});

test('check rejects unknown fields, duplicate IDs, sparse arrays, invalid Text, isolated surrogates, and accessors without invocation', () => {
  const request = makeRequest();
  const unknown = makeResult(request);
  unknown.extra = true;
  expectCode('INVALID_ARGUMENT', () => api.checkUxResult(request, unknown));

  const duplicateFinding = makeResult(request, {findings: [finding(), finding()]});
  expectCode('INVALID_ARGUMENT', () => api.checkUxResult(request, duplicateFinding));
  const duplicateTest = makeResult(request, {tests: [uxTest(), uxTest()]});
  expectCode('INVALID_ARGUMENT', () => api.checkUxResult(request, duplicateTest));

  const sparse = makeResult(request);
  sparse.covered = new Array(1);
  expectCode('INVALID_ARGUMENT', () => api.checkUxResult(request, sparse));

  for (const value of ['', '   ', 'x'.repeat(4001), '\ud800', '\udc00']) {
    const invalidText = makeResult(request, {covered: [value]});
    expectCode('INVALID_ARGUMENT', () => api.checkUxResult(request, invalidText));
  }
  assert.equal(api.checkUxResult(request, makeResult(request, {covered: [' padded text ']})).status, 'consistent_by_declaration');
  assert.equal(api.checkUxResult(request, makeResult(request, {covered: ['valid 😀 text']})).status, 'consistent_by_declaration');

  let getterCalls = 0;
  const accessor = makeResult(request);
  Object.defineProperty(accessor, 'covered', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return ['SYNTHETIC'];
    },
  });
  expectCode('INVALID_ARGUMENT', () => api.checkUxResult(request, accessor));
  assert.equal(getterCalls, 0);
});

test('prepare and check accept frozen null-prototype data and return ordinary detached data', () => {
  const rawEnvelope = toNullPrototype(makeEnvelope());
  Object.setPrototypeOf(rawEnvelope.environment.catalog.entries, null);
  const envelope = deepFreeze(rawEnvelope);
  const prepared = api.prepareUxTask(envelope);
  assert.equal(Object.getPrototypeOf(prepared), Object.prototype);
  assert.equal(Object.getPrototypeOf(prepared.moduleIds), Array.prototype);

  const request = deepFreeze(toNullPrototype(makeRequest()));
  const result = deepFreeze(toNullPrototype(makeResult(makeRequest())));
  const checked = api.checkUxResult(request, result);
  assert.equal(Object.getPrototypeOf(checked), Object.prototype);
  assert.equal(Object.getPrototypeOf(checked.handoff), Object.prototype);
  assert.equal(Object.getPrototypeOf(checked.handoff.qa.tests), Array.prototype);
});

test('CLI catalog and help emit one JSON line; unknown, duplicate, positional, and missing options fail cleanly', () => {
  const catalog = runCli(['catalog']);
  assert.equal(catalog.status, 0, catalog.stderr);
  assert.equal(catalog.stderr, '');
  assert.deepEqual(parseLine(catalog.stdout), EXPECTED_CATALOG);

  const help = runCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(parseLine(help.stdout).usage, /ux-cli\.js/u);

  for (const args of [[], ['help'], ['unknown'], ['--help', 'extra'], ['catalog', '--help'], ['prepare', '--help'], ['check', '--help'], ['catalog', 'extra'], ['prepare'], ['prepare', '--envelope', 'a', '--envelope', 'b', '--out', 'c'], ['check', '--request', 'a'], ['check', '--other', 'a', '--request', 'b', '--result', 'c']]) {
    const failed = runCli(args);
    assert.equal(failed.status, 1, args.join(' '));
    assert.equal(failed.stdout, '');
    assert.equal(parseLine(failed.stderr).error.code, 'INVALID_ARGUMENT');
  }
});

test('CLI prepare writes exact prompt bytes once with mode 0600 and preserves an existing output', (t) => {
  const directory = temporaryDirectory(t);
  const envelopePath = join(directory, 'envelope.json');
  const outputPath = join(directory, 'prompt.txt');
  writeFileSync(envelopePath, JSON.stringify(makeEnvelope()));
  const run = runCli(['prepare', '--envelope', envelopePath, '--out', outputPath], directory);
  assert.equal(run.status, 0, run.stderr);
  const payload = parseLine(run.stdout);
  const bytes = readFileSync(outputPath);
  assert.equal(payload.out, outputPath);
  assert.equal(payload.bytes, bytes.length);
  assert.equal(payload.requestId, 'SYNTHETIC.REQUEST');
  assert.deepEqual(payload.moduleIds, ['UX-CORE', 'UX-EVIDENCE', 'UX-INTERACTION', 'UX-WEB']);
  assertPosixMode(lstatSync(outputPath).mode, 0o600);
  assert.equal(bytes.toString('utf8'), api.prepareUxTask(makeEnvelope()).prompt);

  const before = Buffer.from(bytes);
  const second = runCli(['prepare', '--envelope', envelopePath, '--out', outputPath], directory);
  assert.equal(second.status, 1);
  assert.equal(second.stdout, '');
  assert.equal(parseLine(second.stderr).error.code, 'OUTPUT_EXISTS');
  assert.deepEqual(readFileSync(outputPath), before);
});

test('CLI check accepts bare or whole fenced JSON and rejects surrounding prose with empty stdout', (t) => {
  const directory = temporaryDirectory(t);
  const request = makeRequest();
  const result = makeResult(request);
  const requestPath = join(directory, 'request.json');
  const barePath = join(directory, 'result.json');
  const fencedPath = join(directory, 'result-fenced.txt');
  const prosePath = join(directory, 'result-prose.txt');
  writeFileSync(requestPath, JSON.stringify(request));
  writeFileSync(barePath, JSON.stringify(result));
  writeFileSync(fencedPath, `\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n`);
  writeFileSync(prosePath, `before\n\`\`\`json\n${JSON.stringify(result)}\n\`\`\``);

  const bare = runCli(['check', '--request', requestPath, '--result', barePath], directory);
  const fenced = runCli(['check', '--request', requestPath, '--result', fencedPath], directory);
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(fenced.status, 0, fenced.stderr);
  assert.deepEqual(parseLine(bare.stdout), parseLine(fenced.stdout));

  const prose = runCli(['check', '--request', requestPath, '--result', prosePath], directory);
  assert.equal(prose.status, 1);
  assert.equal(prose.stdout, '');
  assert.equal(parseLine(prose.stderr).error.code, 'INVALID_ARGUMENT');
});

test('CLI rejects an input path replaced by a symlink after its regular-file check', (t) => {
  const directory = temporaryDirectory(t);
  const requestPath = join(directory, 'request.json');
  const resultPath = join(directory, 'result.json');
  const replacementPath = join(directory, 'replacement.json');
  const request = makeRequest();
  writeFileSync(requestPath, JSON.stringify(request));
  writeFileSync(resultPath, '{}');
  writeFileSync(replacementPath, JSON.stringify(makeResult(request, {advice: 'pass'})));

  const originalLstat = fs.lstatSync;
  let replaced = false;
  try {
    fs.lstatSync = function (file, ...args) {
      const stat = originalLstat(file, ...args);
      if (!replaced && file === resultPath) {
        replaced = true;
        fs.unlinkSync(resultPath);
        fs.symlinkSync(replacementPath, resultPath);
      }
      return stat;
    };
    syncBuiltinESMExports();

    expectCode('INVALID_ARGUMENT', () => runUxCli([
      'check', '--request', requestPath, '--result', resultPath,
    ]));
    assert.equal(replaced, true);
  } finally {
    fs.lstatSync = originalLstat;
    syncBuiltinESMExports();
  }
});

test('CLI rejects FIFO input as INVALID_ARGUMENT without blocking', (t) => {
  const directory = temporaryDirectory(t);
  const fifoPath = join(directory, 'input.json');
  const outputPath = join(directory, 'prompt.txt');
  const created = spawnSync('mkfifo', [fifoPath], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  assert.equal(created.error, undefined, created.error?.message);
  assert.equal(created.status, 0, created.stderr);

  const run = spawnSync(process.execPath, [
    cliPath,
    'prepare',
    '--envelope', fifoPath,
    '--out', outputPath,
  ], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 2_000,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024,
  });
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, '');
  assert.equal(parseLine(run.stderr).error.code, 'INVALID_ARGUMENT');
});

test('CLI rejects non-files, symlinks, oversized bytes, malformed UTF-8/JSON, and never echoes input content', (t) => {
  const directory = temporaryDirectory(t);
  const valid = join(directory, 'valid.json');
  const symbolic = join(directory, 'symbolic.json');
  const oversized = join(directory, 'oversized.json');
  const invalidUtf8 = join(directory, 'invalid-utf8.json');
  const malformed = join(directory, 'malformed.json');
  writeFileSync(valid, JSON.stringify(makeEnvelope()));
  symlinkSync(valid, symbolic);
  writeFileSync(oversized, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
  writeFileSync(invalidUtf8, Buffer.from([0xff]));
  writeFileSync(malformed, '{"SECRET-MARKER":');

  for (const [index, input] of [directory, symbolic, oversized, invalidUtf8, malformed].entries()) {
    const output = join(directory, `out-${index}.txt`);
    const run = runCli(['prepare', '--envelope', input, '--out', output], directory);
    assert.equal(run.status, 1, input);
    assert.equal(run.stdout, '');
    const error = parseLine(run.stderr).error;
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.equal(run.stderr.includes('SECRET-MARKER'), false);
  }
});

test('CLI includes sorted reasons only when supplied by the contract error', (t) => {
  const directory = temporaryDirectory(t);
  const request = makeRequest({independence: true});
  const result = makeResult(request, {independent: false, complianceClaimed: true});
  const requestPath = join(directory, 'request.json');
  const resultPath = join(directory, 'result.json');
  writeFileSync(requestPath, JSON.stringify(request));
  writeFileSync(resultPath, JSON.stringify(result));
  const run = runCli(['check', '--request', requestPath, '--result', resultPath], directory);
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.deepEqual(parseLine(run.stderr), {
    error: {
      code: 'INCONSISTENT_RESULT',
      message: 'UX result is internally inconsistent',
      reasons: ['COMPLIANCE_CLAIM', 'INDEPENDENCE_MISSING'],
    },
  });
});
