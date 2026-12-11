import test from 'node:test';
import { assertPosixMode } from "./fs-capabilities.js";
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as uxTask from '../src/ux-task.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'ux-cli.js');
const UX_MODULE = path.join(ROOT, 'src', 'ux-task.js');
const UX_DOC = path.join(ROOT, 'docs', 'ux-task.md');
const SOURCE = path.join(ROOT, 'docs', 'sources', 'ux-expert-v2.1.0.md');
const RUN_ROOT = mkdtempSync(path.join(os.tmpdir(), 'pm-ux-task-acceptance-'));
const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const SOURCE_SHA256 = 'ca1e1f07a62057925f01d581663732f5d85fda83ee585a8324f02636e1e14fef';
const FIXED_REQUEST_DIGEST = 'b58b0c734aba68aec472c021e8c317e951b69adf56a3dbac4820edd0a3a93895';

const MODULE_SPECS = [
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
];

const EXPECTED_CATALOG = {
  revision: 1,
  entries: [
    { id: 'UX-CORE', version: '2.1.0', sha256: '3ecfed219b1a6296759689f92c5e7285984dfdafc45af4ed003ad36bca99aecb', utf16Units: 2056 },
    { id: 'UX-EVIDENCE', version: '2.1.0', sha256: 'bd5562b5159dbce08896d634a3b70d39d30a406a0fd869d761de6c0c7194adc8', utf16Units: 342 },
    { id: 'UX-RESEARCH', version: '2.1.0', sha256: '8f7dd491b4c25e5eb8460c0fecfc38a7d28e7c748df7a45b3d5dcb8d3a6333e4', utf16Units: 427 },
    { id: 'UX-INTERACTION', version: '2.1.0', sha256: 'a1748d25866435a0a943b193b3dec6fc3d18eec6da12ea71262612e18ea02aa9', utf16Units: 427 },
    { id: 'UX-SYSTEM', version: '2.1.0', sha256: 'd2b0cfa402315c31804d09a7b97dfa2a7d1c42a21923685413fd731070f63450', utf16Units: 503 },
    { id: 'UX-DESKTOP', version: '2.1.0', sha256: '044d3989dd6f8c6e8a573a9f7ec2fda1419df09751da25800465ec4c27e57323', utf16Units: 174 },
    { id: 'UX-WEB', version: '2.1.0', sha256: 'a288b54519f06d26c23b222a94ba4ddd20612ea1f9991be01dbec48070b6a1c2', utf16Units: 91 },
    { id: 'UX-MOBILE', version: '2.1.0', sha256: 'cf0215bb8179c0786276ae1621d9beacce05403240503b00a82fd26df6cb6e1f', utf16Units: 71 },
    { id: 'UX-HMI', version: '2.1.0', sha256: 'ec2e86cc21b7a393a0a95b7a340e0721922191cd32ea32ec166437c8cba4ceb4', utf16Units: 191 },
    { id: 'UX-ACCESSIBILITY', version: '2.1.0', sha256: 'f80b26b73eb4b584592668ebafd46911c83ebbad061825a3afaa83497f164a45', utf16Units: 496 },
    { id: 'UX-TEMPLATES', version: '2.1.0', sha256: '80d7e33848b18d27826e761a4d804a81febb701bcd18938339fd228c12d5d7cd', utf16Units: 778 },
    { id: 'UX-AUTOMATION', version: '2.1.0', sha256: 'ae0a78f5eb4f829c3e2700c1198390049e7d484f57eeb026b1ce2ec963d07a8d', utf16Units: 764 },
  ],
};

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function clone(value) {
  return structuredClone(value);
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function requestDigestOracle(request) {
  return sha256(Buffer.from(canonicalJson(request), 'utf8'));
}

function sourceOracle() {
  const bytes = readFileSync(SOURCE);
  const text = bytes.toString('utf8');
  const withoutTerminalLf = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = withoutTerminalLf.split('\n');
  const bodies = new Map();
  const entries = MODULE_SPECS.map(([id, ranges]) => {
    const body = ranges
      .map(([first, last]) => lines.slice(first - 1, last).join('\n'))
      .join('\n\n');
    bodies.set(id, body);
    return {
      id,
      version: '2.1.0',
      sha256: sha256(Buffer.from(body, 'utf8')),
      utf16Units: body.length,
    };
  });
  return { bytes, text, lines, bodies, catalog: { revision: 1, entries } };
}

const SOURCE_ORACLE = sourceOracle();
const CATALOG_BY_ID = new Map(EXPECTED_CATALOG.entries.map((entry) => [entry.id, entry]));
const SELECTED_IDS = ['UX-CORE', 'UX-EVIDENCE', 'UX-INTERACTION', 'UX-WEB'];

function requestModule(id) {
  return {
    ...clone(CATALOG_BY_ID.get(id)),
    reason: `Synthetic bounded use of ${id}.`,
  };
}

function makeRequest() {
  const entries = [
    requestModule('UX-WEB'),
    requestModule('UX-CORE'),
    requestModule('UX-INTERACTION'),
    requestModule('UX-EVIDENCE'),
  ];
  return {
    contract: 'pm.expert-use',
    contractVersion: 1,
    role: 'ux-expert',
    requestId: 'UX-REQ-ACCEPTANCE',
    requestRevision: 3,
    taskId: 'T-055-ACCEPTANCE',
    attemptId: 'ATTEMPT-1',
    source: {
      kind: 'verbatim',
      reference: 'Synthetic user confirmation for the bounded UX task.',
      reconciled: true,
    },
    requirementIds: ['REQ-UX-1', 'REQ-UX-2'],
    goal: 'Review a synthetic Web interaction without running external tools.',
    nonGoals: ['No real project data.', 'No model invocation.'],
    acceptance: 'Return a deterministic prompt and declaration-only result check.',
    reason: 'Exercise the frozen T-055 contract.',
    evidenceLimits: ['All evidence is synthetic.'],
    mode: 'design',
    depth: 'standard',
    platforms: ['Web'],
    model: { provider: 'synthetic-provider', model: 'synthetic-model' },
    scope: {
      revision: 7,
      complete: true,
      readResources: ['synthetic:/brief', 'synthetic:/screen'],
      writeResources: ['synthetic:/ux-result'],
      externalActions: ['ux.automation', 'ux.research'],
      outputResource: 'synthetic:/ux-result',
      dataClass: 'synthetic',
      prohibitions: ['No network.', 'No subprocess.', 'No real user research.'],
    },
    runtimeRef: {
      baseRevision: 11,
      host: 'synthetic-host',
      expertProfileId: 'UX-PROFILE-1',
      expertProfileRevision: 5,
    },
    modules: {
      catalogRevision: 1,
      contentBudgetUtf16: entries.reduce((sum, entry) => sum + entry.utf16Units, 0),
      entries,
    },
    budget: {
      toolTimeoutSeconds: 20,
      taskTimeoutSeconds: 100,
      cleanupSeconds: 5,
      attemptLimit: 1,
    },
    independence: { required: false, from: [] },
    requiredCapabilities: [],
  };
}

function bindingFor(request) {
  return {
    requestId: request.requestId,
    requestRevision: request.requestRevision,
    taskId: request.taskId,
    attemptId: request.attemptId,
    requestDigest: requestDigestOracle(request),
  };
}

function makeDecision(request) {
  return {
    decisionId: 'UX-DECISION-1',
    choice: 'confirmed',
    binding: bindingFor(request),
    model: { ...request.model },
    source: {
      origin: 'user',
      kind: 'verbatim',
      reference: 'Synthetic explicit confirmation for this request.',
      reconciled: true,
    },
    executionAllowed: true,
    evidence: 'Synthetic confirmation evidence.',
    revoked: false,
  };
}

function verifiedCapability(name) {
  return {
    name,
    availability: 'supported',
    verification: 'passed',
    evidence: `Synthetic evidence for ${name}.`,
  };
}

function makeEnvironment(request) {
  return {
    need: 'needed',
    scopeVerified: true,
    conflict: 'none',
    runtime: {
      revision: request.runtimeRef.baseRevision,
      state: 'confirmed',
      host: request.runtimeRef.host,
      evidence: 'Synthetic runtime evidence.',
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
      evidence: 'Synthetic profile evidence.',
    },
    modelAvailability: {
      availability: 'supported',
      verification: 'passed',
      evidence: 'Synthetic model availability evidence.',
    },
    capabilities: [
      verifiedCapability('expert.dispatch'),
      verifiedCapability('expert.observe'),
      verifiedCapability('expert.modules'),
    ],
    independence: { prepared: false, evidence: null },
    execution: { binding: bindingFor(request), state: 'unused' },
    catalog: clone(EXPECTED_CATALOG),
  };
}

function makeEnvelope() {
  const request = makeRequest();
  return makeEnvelopeForRequest(request);
}

function makeEnvelopeForRequest(request) {
  return {
    request,
    decision: makeDecision(request),
    environment: makeEnvironment(request),
  };
}

function makeFinding(id, overrides = {}) {
  return {
    id,
    requirementId: 'REQ-UX-1',
    location: `Synthetic location for ${id}.`,
    steps: [`Open synthetic state ${id}.`, 'Inspect the declared behavior.'],
    expected: 'The declared behavior is understandable and recoverable.',
    actual: 'The synthetic fixture records a bounded observation.',
    impact: 'Synthetic impact only.',
    severity: 'medium',
    evidenceKind: 'static',
    evidence: `Synthetic evidence for ${id}.`,
    recommendation: 'Keep the behavior explicit and testable.',
    acceptanceCheck: `Recheck ${id} against the approved requirement.`,
    ...overrides,
  };
}

function makeUxTest(id, overrides = {}) {
  return {
    id,
    requirementId: 'REQ-UX-1',
    description: `Synthetic UX test ${id}.`,
    result: 'not_run',
    evidence: null,
    ...overrides,
  };
}

function makeResult(request = makeRequest()) {
  return {
    contract: 'pm.ux-result',
    version: 1,
    requestId: request.requestId,
    requestDigest: requestDigestOracle(request),
    mode: request.mode,
    depth: request.depth,
    independent: false,
    covered: ['REQ-UX-1 is covered.', 'REQ-UX-2 is partially covered.'],
    notCovered: ['No real browser was used.'],
    assumptions: ['The supplied declarations are accurate.'],
    findings: [
      makeFinding('F-STATIC'),
      makeFinding('F-HYPOTHESIS', {
        severity: 'high',
        evidenceKind: 'hypothesis',
        actual: 'The behavior was not executed.',
        evidence: 'Synthetic hypothesis requiring validation.',
      }),
      makeFinding('F-OBSERVED', {
        requirementId: 'REQ-UX-2',
        severity: 'low',
        evidenceKind: 'observed',
      }),
    ],
    tests: [
      makeUxTest('T-PASSED', { result: 'passed', evidence: 'Synthetic runtime record.' }),
      makeUxTest('T-NOT-RUN', { requirementId: 'REQ-UX-2' }),
    ],
    userResearchPerformed: true,
    complianceClaimed: false,
    advice: 'needs_validation',
    limits: ['Synthetic declarations are not content verification.'],
    nextActions: ['Run independent QA in an authorized environment.'],
  };
}

function minimalResult(request = makeRequest()) {
  const result = makeResult(request);
  result.covered = ['The synthetic scope is covered.'];
  result.notCovered = [];
  result.assumptions = [];
  result.findings = [];
  result.tests = [];
  result.userResearchPerformed = false;
  result.advice = 'needs_validation';
  result.limits = [];
  result.nextActions = [];
  return result;
}

function expectedCheckResult(request, result) {
  let high = 0;
  let medium = 0;
  let low = 0;
  let hypothesis = 0;
  for (const finding of result.findings) {
    if (finding.severity === 'high') high += 1;
    if (finding.severity === 'medium') medium += 1;
    if (finding.severity === 'low') low += 1;
    if (finding.evidenceKind === 'hypothesis') hypothesis += 1;
  }
  return {
    status: 'consistent_by_declaration',
    requestId: request.requestId,
    requestDigest: requestDigestOracle(request),
    advice: result.advice,
    counts: {
      high,
      medium,
      low,
      hypothesis,
      testsPassed: result.tests.filter((entry) => entry.result === 'passed').length,
      testsFailed: result.tests.filter((entry) => entry.result === 'failed').length,
      testsNotRun: result.tests.filter((entry) => entry.result === 'not_run').length,
    },
    handoff: {
      pm: {
        advice: result.advice,
        assumptions: clone(result.assumptions),
        notCovered: clone(result.notCovered),
        limits: clone(result.limits),
        nextActions: clone(result.nextActions),
      },
      developer: result.findings
        .filter((finding) => finding.evidenceKind !== 'hypothesis')
        .map((finding) => ({
          findingId: finding.id,
          requirementId: finding.requirementId,
          location: finding.location,
          expected: finding.expected,
          actual: finding.actual,
          recommendation: finding.recommendation,
          severity: finding.severity,
        })),
      qa: {
        checks: result.findings.map((finding) => ({
          findingId: finding.id,
          requirementId: finding.requirementId,
          steps: clone(finding.steps),
          acceptanceCheck: finding.acceptanceCheck,
        })),
        tests: clone(result.tests),
      },
    },
    contentVerified: false,
    effects: [],
    hostActionExecuted: false,
    productAccepted: false,
  };
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) deepFreeze(descriptor.value, seen);
  }
  return Object.freeze(value);
}

function reverseObjectKeys(value) {
  if (Array.isArray(value)) return value.map(reverseObjectKeys);
  if (value && typeof value === 'object') {
    const output = {};
    for (const key of Object.keys(value).reverse()) output[key] = reverseObjectKeys(value[key]);
    return output;
  }
  return value;
}

function countOccurrences(text, fragment) {
  if (fragment.length === 0) return 0;
  let count = 0;
  let offset = 0;
  while (true) {
    const found = text.indexOf(fragment, offset);
    if (found === -1) return count;
    count += 1;
    offset = found + fragment.length;
  }
}

function expectApiError(code, operation, reasons) {
  let caught;
  try {
    operation();
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof Error, `expected ${code}`);
  assert.equal(caught.code, code);
  assert.equal(caught instanceof TypeError, false);
  assert.equal(caught instanceof RangeError, false);
  if (reasons === undefined) assert.equal(Object.hasOwn(caught, 'reasons'), false);
  else assert.deepEqual(caught.reasons, reasons);
  return caught;
}

function collectObjects(value, output = new Set()) {
  if (value === null || typeof value !== 'object' || output.has(value)) return output;
  output.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) collectObjects(descriptor.value, output);
  }
  return output;
}

function assertOrdinaryDetached(value, inputObjects, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(inputObjects.has(value), false);
  assert.equal(Object.getPrototypeOf(value), Array.isArray(value) ? Array.prototype : Object.prototype);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) {
      assertOrdinaryDetached(descriptor.value, inputObjects, seen);
    }
  }
}

function writeNew(filePath, data, options = {}) {
  writeFileSync(filePath, data, { flag: 'wx', ...options });
  return filePath;
}

function writeJson(name, value) {
  return writeNew(path.join(RUN_ROOT, name), JSON.stringify(value));
}

function childEnvironment() {
  const environment = { ...process.env };
  delete environment.NODE_OPTIONS;
  delete environment.NODE_NO_WARNINGS;
  delete environment.NODE_REDIRECT_WARNINGS;
  delete environment.NODE_PENDING_DEPRECATION;
  return environment;
}

function runCli(argv, { cwd = RUN_ROOT, timeout = 20_000 } = {}) {
  return spawnSync(process.execPath, [CLI, ...argv], {
    cwd,
    env: childEnvironment(),
    input: Buffer.alloc(0),
    encoding: null,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function assertChildSettled(result) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
}

function parseOneJsonLine(buffer, label) {
  assert(Buffer.isBuffer(buffer), `${label}: Buffer expected`);
  assert.equal(buffer.at(-1), 0x0a, `${label}: terminal LF expected`);
  const text = buffer.toString('utf8');
  assert.equal(text.slice(0, -1).includes('\n'), false, `${label}: exactly one physical line expected`);
  return JSON.parse(text);
}

function assertCliSuccess(result) {
  assertChildSettled(result);
  assert.equal(result.status, 0, result.stderr?.toString('utf8'));
  assert.equal(result.stderr.length, 0);
  return parseOneJsonLine(result.stdout, 'CLI success');
}

function assertCliFailure(result, code, reasons) {
  assertChildSettled(result);
  assert.equal(result.status, 1, result.stderr?.toString('utf8'));
  assert.equal(result.stdout.length, 0);
  const payload = parseOneJsonLine(result.stderr, 'CLI failure');
  assert.deepEqual(Object.keys(payload), ['error']);
  assert.deepEqual(
    Object.keys(payload.error).sort(),
    reasons === undefined ? ['code', 'message'] : ['code', 'message', 'reasons'],
  );
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, 'string');
  assert.notEqual(payload.error.message.length, 0);
  if (reasons !== undefined) assert.deepEqual(payload.error.reasons, reasons);
  return payload.error;
}

function noPermissionsRequest({ independenceRequired = false } = {}) {
  const request = makeRequest();
  request.scope.externalActions = [];
  if (independenceRequired) request.independence = { required: true, from: ['IMPLEMENTER-1'] };
  return request;
}

function makeCombinedInconsistentResult(request) {
  const result = minimalResult(request);
  result.independent = false;
  result.covered = ['Synthetic inconsistent coverage declaration.'];
  result.findings = [makeFinding('F-RUNTIME', {
    requirementId: 'REQ-UNKNOWN',
    severity: 'high',
    evidenceKind: 'runtime',
  })];
  result.tests = [
    makeUxTest('T-PASS', {
      requirementId: 'REQ-UNKNOWN',
      result: 'passed',
      evidence: null,
    }),
    makeUxTest('T-NOT', {
      result: 'not_run',
      evidence: 'Evidence is forbidden for not_run.',
    }),
  ];
  result.userResearchPerformed = true;
  result.complianceClaimed = true;
  result.advice = 'pass';
  return result;
}

const COMBINED_REASONS = [
  'COMPLIANCE_CLAIM',
  'INDEPENDENCE_MISSING',
  'NOT_RUN_WITH_EVIDENCE:T-NOT',
  'PASS_WITH_OPEN_ISSUES',
  'RESEARCH_NOT_ALLOWED',
  'RUNTIME_NOT_ALLOWED:F-RUNTIME',
  'RUNTIME_NOT_ALLOWED:T-PASS',
  'TEST_EVIDENCE_MISSING:T-PASS',
  'UNKNOWN_REQUIREMENT:REQ-UNKNOWN',
];

test('independent source literals reproduce the frozen source and full catalog', () => {
  assert.equal(sha256(SOURCE_ORACLE.bytes), SOURCE_SHA256);
  assert.equal(SOURCE_ORACLE.lines.length, 375);
  assert.deepEqual(SOURCE_ORACLE.catalog, EXPECTED_CATALOG);
  assert.deepEqual(MODULE_SPECS.map(([id]) => id), EXPECTED_CATALOG.entries.map(({ id }) => id));
  for (const entry of EXPECTED_CATALOG.entries) {
    const body = SOURCE_ORACLE.bodies.get(entry.id);
    assert.equal(body.endsWith('\n'), false, entry.id);
    assert.equal(body.length, entry.utf16Units, entry.id);
    assert.equal(sha256(Buffer.from(body, 'utf8')), entry.sha256, entry.id);
  }
});

test('module exports exactly the three synchronous APIs and uses only Node/local imports', () => {
  assert.deepEqual(Object.keys(uxTask).sort(), ['checkUxResult', 'prepareUxTask', 'uxCatalog']);
  assert.equal(Object.hasOwn(uxTask, 'default'), false);
  for (const value of Object.values(uxTask)) assert.equal(typeof value, 'function');

  for (const filePath of [UX_MODULE, CLI]) {
    const source = readFileSync(filePath, 'utf8');
    const imports = [
      ...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g),
      ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map((match) => match[1]);
    for (const specifier of imports) {
      assert(specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'), specifier);
      assert.notEqual(specifier, 'node:child_process');
      assert.notEqual(specifier, 'node:sqlite');
      assert.notEqual(specifier, 'node:http');
      assert.notEqual(specifier, 'node:https');
      assert.notEqual(specifier, 'node:net');
    }
  }

  const catalog = uxTask.uxCatalog();
  assert.equal(catalog instanceof Promise, false);
  const request = makeRequest();
  const checked = uxTask.checkUxResult(request, makeResult(request));
  assert.equal(checked instanceof Promise, false);
  const prepared = uxTask.prepareUxTask(makeEnvelope());
  assert.equal(prepared instanceof Promise, false);
});

test('Chinese usage guide documents the bounded API, CLI, and a complete synthetic example', () => {
  const guide = readFileSync(UX_DOC, 'utf8');
  assert.match(guide, /```mermaid/u);
  assert.match(guide, /\|\s*项\s*\|/u);
  for (const marker of [
    'uxCatalog', 'prepareUxTask', 'checkUxResult',
    'node src/ux-cli.js catalog',
    'node src/ux-cli.js prepare --envelope FILE --out',
    'node src/ux-cli.js check --request FILE --result FILE',
    'SYNTHETIC', 'const request =', 'const envelope =', 'const result =',
    '不运行模型', '不联网', '不启动进程', '不读写计划库',
  ]) assert.match(guide, new RegExp(marker));
});

test('uxCatalog is exact, deterministic, and read-only with respect to the source', () => {
  const sourceBefore = readFileSync(SOURCE);
  const first = uxTask.uxCatalog();
  const second = uxTask.uxCatalog();
  assert.deepEqual(first, EXPECTED_CATALOG);
  assert.deepEqual(second, EXPECTED_CATALOG);
  if (!Object.isFrozen(first.entries) && !Object.isFrozen(first.entries[0])) {
    first.entries[0].sha256 = '0'.repeat(64);
    first.entries.push({ id: 'UX-EXTRA' });
    assert.deepEqual(uxTask.uxCatalog(), EXPECTED_CATALOG);
  }
  assert.deepEqual(readFileSync(SOURCE), sourceBefore);
});

test('prepare returns a deterministic bounded prompt with canonical request data and only selected modules', () => {
  const envelope = makeEnvelope();
  const inputObjects = collectObjects(envelope);
  const before = canonicalJson(envelope);
  const frozen = deepFreeze(envelope);
  const result = uxTask.prepareUxTask(frozen);
  const repeated = uxTask.prepareUxTask(reverseObjectKeys(clone(envelope)));
  const digest = requestDigestOracle(envelope.request);
  assert.equal(digest, FIXED_REQUEST_DIGEST);

  assert.deepEqual(Object.keys(result).sort(), [
    'effects', 'hostActionExecuted', 'moduleIds', 'productAccepted', 'prompt',
    'requestDigest', 'requestId',
  ]);
  assert.equal(result.requestId, envelope.request.requestId);
  assert.equal(result.requestDigest, digest);
  assert.deepEqual(result.moduleIds, SELECTED_IDS);
  assert.equal(typeof result.prompt, 'string');
  assert.deepEqual(result.effects, []);
  assert.equal(result.hostActionExecuted, false);
  assert.equal(result.productAccepted, false);
  assert.deepEqual(repeated, result);
  assert.equal(canonicalJson(envelope), before);
  assertOrdinaryDetached(result, inputObjects);

  const canonicalRequest = canonicalJson(envelope.request);
  assert.equal(countOccurrences(result.prompt, canonicalRequest), 1);
  const requestDataIndex = result.prompt.indexOf(canonicalRequest);
  const firstModuleIndex = result.prompt.indexOf('## MODULE UX-CORE');
  assert(requestDataIndex >= 0 && requestDataIndex < firstModuleIndex);
  assert.match(result.prompt.slice(Math.max(0, requestDataIndex - 120), requestDataIndex), /(?:数据|data)/i);

  const headers = [...result.prompt.matchAll(/^## MODULE ([A-Z-]+)$/gm)].map((match) => match[1]);
  assert.deepEqual(headers, SELECTED_IDS);
  for (const id of SELECTED_IDS) {
    const block = `## MODULE ${id}\n${SOURCE_ORACLE.bodies.get(id)}`;
    assert.equal(countOccurrences(result.prompt, block), 1, id);
  }
  for (const { id } of EXPECTED_CATALOG.entries) {
    if (!SELECTED_IDS.includes(id)) {
      assert.equal(result.prompt.includes(`## MODULE ${id}`), false, id);
      assert.equal(result.prompt.includes(SOURCE_ORACLE.bodies.get(id)), false, id);
    }
  }

  const roleBoundary = result.prompt.slice(0, requestDataIndex);
  for (const marker of [
    'UX', 'PM', '开发', 'QA', 'scope.readResources', 'scope.writeResources', 'prohibitions',
    '子智能体', '用户研究', '截图', '运行结果', '合规', '评分', '模块正文',
  ]) assert.match(roleBoundary, new RegExp(marker));

  const lastBody = SOURCE_ORACLE.bodies.get('UX-WEB');
  const outputRequirements = result.prompt.slice(result.prompt.indexOf(lastBody) + lastBody.length);
  assert.match(outputRequirements, /JSON/i);
  for (const field of [
    'contract', 'version', 'requestId', 'requestDigest', 'mode', 'depth', 'independent',
    'covered', 'notCovered', 'assumptions', 'findings', 'tests', 'userResearchPerformed',
    'complianceClaimed', 'advice', 'limits', 'nextActions', 'requirementId', 'location',
    'steps', 'expected', 'actual', 'impact', 'severity', 'evidenceKind', 'evidence',
    'recommendation', 'acceptanceCheck', 'description', 'result',
  ]) assert.match(outputRequirements, new RegExp(field));
  assert.match(outputRequirements, new RegExp(envelope.request.requestId));
  assert.match(outputRequirements, new RegExp(digest));
  assert(countOccurrences(result.prompt, envelope.request.requestId) >= 2);

  if (!Object.isFrozen(result.moduleIds) && !Object.isFrozen(result.effects)) {
    result.moduleIds.push('UX-TEMPLATES');
    result.effects.push('forbidden');
    assert.deepEqual(uxTask.prepareUxTask(makeEnvelope()).moduleIds, SELECTED_IDS);
  }
});

test('prepare prompt independently exposes checker rules and actual permissions without loading permission modules', () => {
  const independentRequest = noPermissionsRequest({ independenceRequired: true });
  const independentEnvironment = makeEnvironment(independentRequest);
  independentEnvironment.capabilities.push(verifiedCapability('expert.independent'));
  independentEnvironment.independence = {
    prepared: true,
    evidence: 'Synthetic independent preparation evidence.',
  };
  const cases = [
    {
      envelope: makeEnvelope(),
      automationAllowed: true,
      researchAllowed: true,
      independent: false,
    },
    {
      envelope: {
        request: independentRequest,
        decision: makeDecision(independentRequest),
        environment: independentEnvironment,
      },
      automationAllowed: false,
      researchAllowed: false,
      independent: true,
    },
  ];
  const rules = [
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

  for (const { envelope, automationAllowed, researchAllowed, independent } of cases) {
    const prepared = uxTask.prepareUxTask(envelope);
    assert.equal(uxTask.prepareUxTask(clone(envelope)).prompt, prepared.prompt);
    assert(prepared.prompt.includes(
      `- 本请求允许的 requirementId：${JSON.stringify(envelope.request.requirementIds)}。`,
    ));
    assert(prepared.prompt.includes(`- 本请求 independent 必须填写：${independent}。`));
    assert(prepared.prompt.includes(
      `- 本请求允许运行测试：${automationAllowed ? '是' : '否'}（scope.externalActions ${automationAllowed ? '含' : '不含'} ux.automation）。`,
    ));
    assert(prepared.prompt.includes(
      `- 本请求允许用户研究：${researchAllowed ? '是' : '否'}（scope.externalActions ${researchAllowed ? '含' : '不含'} ux.research）。`,
    ));
    for (const rule of rules) assert(prepared.prompt.includes(rule), rule);
    for (const id of ['UX-RESEARCH', 'UX-AUTOMATION']) {
      assert.equal(prepared.prompt.includes(`## MODULE ${id}`), false, id);
      assert.equal(prepared.prompt.includes(SOURCE_ORACLE.bodies.get(id)), false, id);
    }
  }
});

test('prepare can select every frozen module and keeps catalog order', () => {
  const request = makeRequest();
  request.mode = 'research';
  request.platforms = ['Desktop', 'Web', 'Mobile', 'Industrial/HMI'];
  request.scope.externalActions = ['ux.automation', 'ux.research'];
  request.modules.entries = EXPECTED_CATALOG.entries.map((entry) => ({
    ...clone(entry),
    reason: `Synthetic bounded use of ${entry.id}.`,
  }));
  request.modules.contentBudgetUtf16 = request.modules.entries
    .reduce((sum, entry) => sum + entry.utf16Units, 0);

  const prepared = uxTask.prepareUxTask(makeEnvelopeForRequest(request));
  const expectedIds = EXPECTED_CATALOG.entries.map(({ id }) => id);
  assert.deepEqual(prepared.moduleIds, expectedIds);
  assert.deepEqual(
    [...prepared.prompt.matchAll(/^## MODULE ([A-Z-]+)$/gm)].map((match) => match[1]),
    expectedIds,
  );
  for (const id of expectedIds) {
    assert.equal(
      countOccurrences(prepared.prompt, `## MODULE ${id}\n${SOURCE_ORACLE.bodies.get(id)}`),
      1,
      id,
    );
  }
});

test('prepare checks only requested catalog entries, but compares every selected metadata field and revision', () => {
  const selectedOnly = makeEnvelope();
  selectedOnly.environment.catalog.entries = selectedOnly.environment.catalog.entries
    .filter(({ id }) => SELECTED_IDS.includes(id));
  assert.deepEqual(uxTask.prepareUxTask(selectedOnly).moduleIds, SELECTED_IDS);

  const unrelatedDrift = makeEnvelope();
  unrelatedDrift.environment.catalog.entries
    .find(({ id }) => id === 'UX-MOBILE').sha256 = '0'.repeat(64);
  assert.deepEqual(uxTask.prepareUxTask(unrelatedDrift).moduleIds, SELECTED_IDS);

  const mismatchCases = [
    ['catalog revision', (request, environment) => {
      request.modules.catalogRevision = 2;
      environment.catalog.revision = 2;
    }],
    ['version', (request, environment) => {
      const selected = request.modules.entries.find(({ id }) => id === 'UX-CORE');
      selected.version = '2.1.1';
      environment.catalog.entries.find(({ id }) => id === selected.id).version = selected.version;
    }],
    ['sha256', (request, environment) => {
      const selected = request.modules.entries.find(({ id }) => id === 'UX-CORE');
      selected.sha256 = 'f'.repeat(64);
      environment.catalog.entries.find(({ id }) => id === selected.id).sha256 = selected.sha256;
    }],
    ['utf16Units', (request, environment) => {
      const selected = request.modules.entries.find(({ id }) => id === 'UX-CORE');
      selected.utf16Units += 1;
      request.modules.contentBudgetUtf16 += 1;
      environment.catalog.entries.find(({ id }) => id === selected.id).utf16Units = selected.utf16Units;
    }],
  ];
  for (const [label, mutate] of mismatchCases) {
    const request = makeRequest();
    const environment = makeEnvironment(request);
    mutate(request, environment);
    const envelope = {
      request,
      decision: makeDecision(request),
      environment: {
        ...environment,
        execution: { binding: bindingFor(request), state: 'unused' },
      },
    };
    expectApiError('MODULE_MISMATCH', () => uxTask.prepareUxTask(envelope));
  }

  const ineligibleFirst = makeRequest();
  const ineligibleEnvironment = makeEnvironment(ineligibleFirst);
  ineligibleFirst.modules.entries.find(({ id }) => id === 'UX-CORE').version = '2.1.1';
  ineligibleEnvironment.catalog.entries.find(({ id }) => id === 'UX-CORE').version = '2.1.1';
  ineligibleEnvironment.execution.binding = bindingFor(ineligibleFirst);
  expectApiError(
    'NOT_ELIGIBLE',
    () => uxTask.prepareUxTask({
      request: ineligibleFirst,
      decision: null,
      environment: ineligibleEnvironment,
    }),
    ['USER_DECISION_MISSING'],
  );
});

test('prepare rejects malformed envelopes and nested declarations before eligibility evaluation', () => {
  const malformed = [];
  const extra = makeEnvelope();
  extra.extra = true;
  malformed.push(extra);
  const missing = makeEnvelope();
  delete missing.environment;
  malformed.push(missing);
  const symbolic = makeEnvelope();
  symbolic[Symbol('hidden')] = true;
  malformed.push(symbolic);
  const hidden = makeEnvelope();
  Object.defineProperty(hidden, 'hidden', { value: true, enumerable: false });
  malformed.push(hidden);
  const badDecision = makeEnvelope();
  badDecision.decision.extra = true;
  malformed.push(badDecision);
  const badEnvironment = makeEnvelope();
  badEnvironment.environment.extra = true;
  malformed.push(badEnvironment);
  for (const envelope of malformed) {
    expectApiError('INVALID_ARGUMENT', () => uxTask.prepareUxTask(envelope));
  }

  let getterCalls = 0;
  for (const [target, key] of [
    [makeEnvelope(), 'request'],
    [makeEnvelope().decision, 'binding'],
    [makeEnvelope().environment, 'catalog'],
  ]) {
    Object.defineProperty(target, key, {
      enumerable: true,
      get() {
        getterCalls += 1;
        return null;
      },
    });
    const envelope = key === 'request'
      ? target
      : key === 'binding'
        ? { ...makeEnvelope(), decision: target }
        : { ...makeEnvelope(), environment: target };
    expectApiError('INVALID_ARGUMENT', () => uxTask.prepareUxTask(envelope));
  }
  assert.equal(getterCalls, 0);
});

test('source checksum changes produce MODULE_SOURCE_CHANGED for catalog and prepare in a synthetic copy', () => {
  const project = path.join(RUN_ROOT, 'changed-source-project');
  mkdirSync(path.join(project, 'docs', 'sources'), { recursive: true });
  cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true });
  writeNew(path.join(project, 'package.json'), JSON.stringify({ type: 'module' }));
  writeNew(
    path.join(project, 'docs', 'sources', 'ux-expert-v2.1.0.md'),
    Buffer.concat([readFileSync(SOURCE), Buffer.from('synthetic checksum change\n')]),
  );
  const eligible = makeEnvelope();
  const ineligible = makeEnvelope();
  ineligible.decision = null;
  writeNew(path.join(project, 'eligible.json'), JSON.stringify(eligible));
  writeNew(path.join(project, 'ineligible.json'), JSON.stringify(ineligible));
  writeNew(path.join(project, 'probe.mjs'), [
    "import { readFileSync } from 'node:fs';",
    "const eligible = JSON.parse(readFileSync('eligible.json', 'utf8'));",
    "const ineligible = JSON.parse(readFileSync('ineligible.json', 'utf8'));",
    'try {',
    "  const api = await import('./src/ux-task.js');",
    '  const capture = (operation) => {',
    '    try { operation(); return null; }',
    "    catch (error) { return { code: error?.code ?? null, reasons: error?.reasons ?? null }; }",
    '  };',
    '  process.stdout.write(JSON.stringify({',
    '    catalog: capture(() => api.uxCatalog()),',
    '    eligible: capture(() => api.prepareUxTask(eligible)),',
    '    ineligible: capture(() => api.prepareUxTask(ineligible)),',
    '    malformed: capture(() => api.prepareUxTask({})),',
    "  }) + '\\n');",
    '} catch (error) {',
    "  process.stdout.write(JSON.stringify({ importError: { code: error?.code ?? null, message: error?.message ?? null } }) + '\\n');",
    '}',
  ].join('\n'));

  const child = spawnSync(process.execPath, ['probe.mjs'], {
    cwd: project,
    env: childEnvironment(),
    input: Buffer.alloc(0),
    encoding: null,
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
  });
  assertChildSettled(child);
  assert.equal(child.status, 0, child.stderr.toString('utf8'));
  assert.equal(child.stderr.length, 0);
  assert.deepEqual(parseOneJsonLine(child.stdout, 'checksum probe'), {
    catalog: { code: 'MODULE_SOURCE_CHANGED', reasons: null },
    eligible: { code: 'MODULE_SOURCE_CHANGED', reasons: null },
    ineligible: { code: 'MODULE_SOURCE_CHANGED', reasons: null },
    malformed: { code: 'INVALID_ARGUMENT', reasons: null },
  });
});

test('prepare reports NOT_ELIGIBLE with the evaluator reason list', () => {
  const envelope = makeEnvelope();
  envelope.decision = null;
  expectApiError(
    'NOT_ELIGIBLE',
    () => uxTask.prepareUxTask(envelope),
    ['USER_DECISION_MISSING'],
  );
});

test('prepare reports MODULE_MISMATCH when an eligible declaration agrees on non-product metadata', () => {
  const request = makeRequest();
  const changed = request.modules.entries.find((entry) => entry.id === 'UX-CORE');
  changed.sha256 = 'f'.repeat(64);
  const environment = makeEnvironment(request);
  environment.catalog.entries.find((entry) => entry.id === 'UX-CORE').sha256 = changed.sha256;
  const envelope = {
    request,
    decision: makeDecision(request),
    environment,
  };
  expectApiError('MODULE_MISMATCH', () => uxTask.prepareUxTask(envelope));
});

test('check returns the exact detached PM/developer/QA handoff and counts', () => {
  const request = makeRequest();
  const result = makeResult(request);
  const expected = expectedCheckResult(request, result);
  const requestBefore = canonicalJson(request);
  const resultBefore = canonicalJson(result);
  const inputObjects = collectObjects(request, collectObjects(result));
  deepFreeze(request);
  deepFreeze(result);

  const actual = uxTask.checkUxResult(request, result);
  assert.deepEqual(actual, expected);
  assert.equal(canonicalJson(request), requestBefore);
  assert.equal(canonicalJson(result), resultBefore);
  assertOrdinaryDetached(actual, inputObjects);
  assert.deepEqual(actual.counts, {
    high: 1,
    medium: 1,
    low: 1,
    hypothesis: 1,
    testsPassed: 1,
    testsFailed: 0,
    testsNotRun: 1,
  });
  assert.deepEqual(actual.handoff.developer.map(({ findingId }) => findingId), ['F-STATIC', 'F-OBSERVED']);
  assert.deepEqual(actual.handoff.qa.checks.map(({ findingId }) => findingId), [
    'F-STATIC', 'F-HYPOTHESIS', 'F-OBSERVED',
  ]);

  if (
    !Object.isFrozen(actual.handoff.pm.assumptions)
    && !Object.isFrozen(actual.handoff.qa.tests[0])
    && !Object.isFrozen(actual.effects)
  ) {
    actual.handoff.pm.assumptions.push('Detached mutation.');
    actual.handoff.qa.tests[0].description = 'Detached mutation.';
    actual.effects.push('Detached mutation.');
    assert.equal(result.assumptions.length, 1);
    assert.notEqual(result.tests[0].description, 'Detached mutation.');
  }
  assert.deepEqual(uxTask.checkUxResult(request, result), expected);
});

test('check enforces closed required schemas, dense arrays, unique IDs, and getter count zero', () => {
  const request = makeRequest();
  const base = makeResult(request);

  for (const key of Object.keys(base)) {
    const candidate = clone(base);
    delete candidate[key];
    expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, candidate));
  }
  for (const key of Object.keys(base.findings[0])) {
    const candidate = clone(base);
    delete candidate.findings[0][key];
    expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, candidate));
  }
  for (const key of Object.keys(base.tests[0])) {
    const candidate = clone(base);
    delete candidate.tests[0][key];
    expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, candidate));
  }

  const extras = [clone(base), clone(base), clone(base)];
  extras[0].extra = true;
  extras[1].findings[0].extra = true;
  extras[2].tests[0].extra = true;
  for (const candidate of extras) {
    expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, candidate));
  }

  const duplicateFinding = clone(base);
  duplicateFinding.findings.push(clone(duplicateFinding.findings[0]));
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, duplicateFinding));
  const duplicateTest = clone(base);
  duplicateTest.tests.push(clone(duplicateTest.tests[0]));
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, duplicateTest));

  const sparse = clone(base);
  sparse.covered = new Array(1);
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, sparse));
  const decorated = clone(base);
  decorated.findings.note = true;
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, decorated));
  const symbolic = clone(base);
  symbolic[Symbol('hidden')] = true;
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, symbolic));
  const hidden = clone(base);
  Object.defineProperty(hidden, 'hidden', { value: true, enumerable: false });
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, hidden));
  const symbolicArray = clone(base);
  symbolicArray.tests[Symbol('hidden')] = true;
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, symbolicArray));
  const hiddenArray = clone(base);
  Object.defineProperty(hiddenArray.findings, 'hidden', { value: true, enumerable: false });
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, hiddenArray));
  const exotic = clone(base);
  Object.setPrototypeOf(exotic.findings[0], { inherited: true });
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, exotic));
  const cyclic = clone(base);
  cyclic.assumptions[0] = cyclic;
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, cyclic));

  let resultGetterCalls = 0;
  const resultAccessor = clone(base);
  Object.defineProperty(resultAccessor, 'advice', {
    enumerable: true,
    get() {
      resultGetterCalls += 1;
      return 'pass';
    },
  });
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, resultAccessor));
  const nestedAccessor = clone(base);
  Object.defineProperty(nestedAccessor.findings[0], 'location', {
    enumerable: true,
    get() {
      resultGetterCalls += 1;
      return 'Must not execute.';
    },
  });
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, nestedAccessor));
  assert.equal(resultGetterCalls, 0);

  let requestGetterCalls = 0;
  const requestAccessor = makeRequest();
  Object.defineProperty(requestAccessor, 'goal', {
    enumerable: true,
    get() {
      requestGetterCalls += 1;
      return 'Must not execute.';
    },
  });
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(requestAccessor, base));
  assert.equal(requestGetterCalls, 0);

  const invalidRequest = makeRequest();
  invalidRequest.extra = true;
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(invalidRequest, base));
});

test('check applies exact Text, Id, enum, boolean, and collection boundaries', () => {
  const request = makeRequest();

  const exactText = minimalResult(request);
  exactText.covered = [' padded text remains valid ', 'NUL\0is allowed by the T-055 Text definition'];
  exactText.findings = [makeFinding('F-TEXT', { location: '😀'.repeat(2000), steps: Array.from({ length: 20 }, (_, index) => `Step ${index}.`) })];
  assert.equal(uxTask.checkUxResult(request, exactText).status, 'consistent_by_declaration');

  const tooLongText = clone(exactText);
  tooLongText.findings[0].location += 'x';
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, tooLongText));
  for (const invalidText of ['', '   ', '\ud800', '\udc00']) {
    const candidate = minimalResult(request);
    candidate.covered = [invalidText];
    expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, candidate));
  }

  const exactId = minimalResult(request);
  exactId.findings = [makeFinding(`A${'x'.repeat(79)}`)];
  assert.equal(uxTask.checkUxResult(request, exactId).status, 'consistent_by_declaration');
  const longId = clone(exactId);
  longId.findings[0].id += 'x';
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, longId));

  for (const field of ['covered', 'notCovered', 'assumptions', 'limits', 'nextActions']) {
    const fifty = minimalResult(request);
    fifty[field] = Array.from({ length: 50 }, (_, index) => `${field} ${index}.`);
    assert.equal(uxTask.checkUxResult(request, fifty).status, 'consistent_by_declaration', field);
    const fiftyOne = clone(fifty);
    fiftyOne[field].push(`${field} 50.`);
    expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, fiftyOne));
  }

  const crossKindAndCaseSensitiveIds = minimalResult(request);
  crossKindAndCaseSensitiveIds.findings = [makeFinding('SAME'), makeFinding('same')];
  crossKindAndCaseSensitiveIds.tests = [makeUxTest('SAME')];
  assert.equal(
    uxTask.checkUxResult(request, crossKindAndCaseSensitiveIds).counts.medium,
    2,
  );

  const hundredFindings = minimalResult(request);
  hundredFindings.findings = Array.from({ length: 100 }, (_, index) => makeFinding(`F-${index}`));
  assert.equal(uxTask.checkUxResult(request, hundredFindings).counts.medium, 100);
  const hundredOneFindings = clone(hundredFindings);
  hundredOneFindings.findings.push(makeFinding('F-100'));
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, hundredOneFindings));

  const hundredTests = minimalResult(request);
  hundredTests.tests = Array.from({ length: 100 }, (_, index) => makeUxTest(`T-${index}`));
  assert.equal(uxTask.checkUxResult(request, hundredTests).counts.testsNotRun, 100);
  const hundredOneTests = clone(hundredTests);
  hundredOneTests.tests.push(makeUxTest('T-100'));
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, hundredOneTests));

  const tooManySteps = minimalResult(request);
  tooManySteps.findings = [makeFinding('F-STEPS', { steps: Array.from({ length: 21 }, (_, index) => `Step ${index}.`) })];
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, tooManySteps));

  const invalidScalars = [
    (value) => { value.contract = 'pm.other'; },
    (value) => { value.version = 2; },
    (value) => { value.requestId = '1bad'; },
    (value) => { value.requestDigest = 'A'.repeat(64); },
    (value) => { value.mode = 'unknown'; },
    (value) => { value.depth = 'unknown'; },
    (value) => { value.independent = 0; },
    (value) => { value.userResearchPerformed = 0; },
    (value) => { value.complianceClaimed = 0; },
    (value) => { value.covered = [1]; },
    (value) => { value.findings[0].steps = [1]; },
    (value) => { value.findings[0].evidence = null; },
    (value) => { value.findings[0].severity = 'critical'; },
    (value) => { value.findings[0].evidenceKind = 'screenshot'; },
    (value) => { value.tests[0].result = 'skipped'; },
    (value) => { value.tests[0].evidence = 1; },
    (value) => { value.advice = 'maybe'; },
  ];
  for (const mutate of invalidScalars) {
    const candidate = makeResult(request);
    mutate(candidate);
    expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, candidate));
  }
});

test('each valid stale binding field uses STALE_RESULT after structural validation', () => {
  const request = makeRequest();
  const mutations = [
    (result) => { result.requestId = 'UX-REQ-OTHER'; },
    (result) => { result.requestDigest = '0'.repeat(64); },
    (result) => { result.mode = 'audit'; },
    (result) => { result.depth = 'deep'; },
  ];
  for (const mutate of mutations) {
    const result = makeResult(request);
    mutate(result);
    expectApiError('STALE_RESULT', () => uxTask.checkUxResult(request, result));
  }

  const invalidAndStale = makeResult(request);
  invalidAndStale.requestId = '1bad';
  invalidAndStale.requestDigest = '0'.repeat(64);
  expectApiError('INVALID_ARGUMENT', () => uxTask.checkUxResult(request, invalidAndStale));
});

test('all inconsistent-result reason codes compose, sort, and deduplicate exactly', () => {
  const request = noPermissionsRequest({ independenceRequired: true });
  const result = makeCombinedInconsistentResult(request);
  expectApiError(
    'INCONSISTENT_RESULT',
    () => uxTask.checkUxResult(request, result),
    COMBINED_REASONS,
  );

  const duplicatedUnknown = clone(result);
  duplicatedUnknown.tests.push(makeUxTest('T-UNKNOWN-2', { requirementId: 'REQ-UNKNOWN' }));
  const error = expectApiError(
    'INCONSISTENT_RESULT',
    () => uxTask.checkUxResult(request, duplicatedUnknown),
    COMBINED_REASONS,
  );
  assert.equal(error.reasons.filter((reason) => reason === 'UNKNOWN_REQUIREMENT:REQ-UNKNOWN').length, 1);
  assert.deepEqual(error.reasons, [...error.reasons].sort());
});

test('independence direction and both passed/failed runtime branches are enforced separately', () => {
  const notRequested = makeRequest();
  const independentResult = minimalResult(notRequested);
  independentResult.independent = true;
  expectApiError(
    'INCONSISTENT_RESULT',
    () => uxTask.checkUxResult(notRequested, independentResult),
    ['INDEPENDENCE_NOT_REQUESTED'],
  );

  for (const state of ['passed', 'failed']) {
    const noAutomation = noPermissionsRequest();
    const result = minimalResult(noAutomation);
    result.tests = [makeUxTest(`T-${state.toUpperCase()}`, {
      result: state,
      evidence: `Synthetic ${state} evidence.`,
    })];
    result.advice = 'blocked';
    expectApiError(
      'INCONSISTENT_RESULT',
      () => uxTask.checkUxResult(noAutomation, result),
      [`RUNTIME_NOT_ALLOWED:T-${state.toUpperCase()}`],
    );
  }
});

test('runtime/research permissions allow declared evidence and failed tests still require evidence', () => {
  const request = makeRequest();
  const permitted = minimalResult(request);
  permitted.findings = [makeFinding('F-RUNTIME-ALLOWED', { evidenceKind: 'runtime' })];
  permitted.tests = [makeUxTest('T-FAILED-ALLOWED', {
    result: 'failed',
    evidence: 'Synthetic failure evidence.',
  })];
  permitted.userResearchPerformed = true;
  permitted.advice = 'blocked';
  const checked = uxTask.checkUxResult(request, permitted);
  assert.deepEqual(checked.counts, {
    high: 0,
    medium: 1,
    low: 0,
    hypothesis: 0,
    testsPassed: 0,
    testsFailed: 1,
    testsNotRun: 0,
  });
  assert.deepEqual(checked.handoff.developer.map(({ findingId }) => findingId), ['F-RUNTIME-ALLOWED']);

  const missingEvidence = minimalResult(request);
  missingEvidence.tests = [makeUxTest('T-FAILED-NO-EVIDENCE', {
    result: 'failed',
    evidence: null,
  })];
  missingEvidence.advice = 'blocked';
  expectApiError(
    'INCONSISTENT_RESULT',
    () => uxTask.checkUxResult(request, missingEvidence),
    ['TEST_EVIDENCE_MISSING:T-FAILED-NO-EVIDENCE'],
  );
});

test('PASS_WITH_OPEN_ISSUES applies to each listed branch and not to allowed pass data', () => {
  const request = makeRequest();
  const clean = minimalResult(request);
  clean.advice = 'pass';
  assert.equal(uxTask.checkUxResult(request, clean).advice, 'pass');

  const cases = [
    (result) => { result.findings = [makeFinding('F-HIGH', { severity: 'high' })]; },
    (result) => { result.tests = [makeUxTest('T-FAILED', { result: 'failed', evidence: 'Synthetic failure evidence.' })]; },
    (result) => { result.tests = [makeUxTest('T-NOT-RUN')]; },
  ];
  for (const mutate of cases) {
    const result = clone(clean);
    mutate(result);
    expectApiError(
      'INCONSISTENT_RESULT',
      () => uxTask.checkUxResult(request, result),
      ['PASS_WITH_OPEN_ISSUES'],
    );
  }

  const allowed = clone(clean);
  allowed.findings = [makeFinding('F-MEDIUM')];
  allowed.tests = [makeUxTest('T-PASS-ALLOWED', { result: 'passed', evidence: 'Synthetic pass evidence.' })];
  assert.equal(uxTask.checkUxResult(request, allowed).advice, 'pass');
});

test('CLI standalone help has the trace-style exact shape, and catalog emits one exact JSON line', () => {
  const help = assertCliSuccess(runCli(['--help']));
  assert.deepEqual(Object.keys(help).sort(), ['commands', 'usage']);
  assert.equal(typeof help.usage, 'string');
  assert.notEqual(help.usage.length, 0);
  assert.deepEqual(Object.keys(help.commands).sort(), ['catalog', 'check', 'prepare']);
  for (const value of Object.values(help.commands)) {
    assert.equal(typeof value, 'string');
    assert.notEqual(value.length, 0);
  }

  const catalog = runCli(['catalog']);
  assert.deepEqual(assertCliSuccess(catalog), EXPECTED_CATALOG);
});

test('CLI prepare creates a new 0600 file with exact API bytes and deterministic summary', () => {
  const envelope = makeEnvelope();
  const inputPath = writeJson('prepare-envelope.json', envelope);
  const inputBefore = readFileSync(inputPath);
  const firstOut = path.join(RUN_ROOT, 'prepared-first.txt');
  const secondOut = path.join(RUN_ROOT, 'prepared-second.txt');
  const expected = uxTask.prepareUxTask(envelope);

  const first = assertCliSuccess(runCli(['prepare', '--envelope', inputPath, '--out', firstOut]));
  assert.deepEqual(first, {
    out: firstOut,
    requestId: expected.requestId,
    requestDigest: expected.requestDigest,
    moduleIds: expected.moduleIds,
    bytes: Buffer.byteLength(expected.prompt, 'utf8'),
  });
  assertPosixMode(statSync(firstOut).mode, 0o600);
  const firstPrompt = readFileSync(firstOut, 'utf8');
  assert.equal(firstPrompt, expected.prompt);
  assert.match(firstPrompt, /本请求允许运行测试：是（scope\.externalActions 含 ux\.automation）/u);
  assert.match(firstPrompt, /本请求允许用户研究：是（scope\.externalActions 含 ux\.research）/u);
  assert.match(firstPrompt, /本请求 independent 必须填写：false/u);
  assert.match(firstPrompt, /静态检查结论写入 finding 或 covered，不得写成 passed\/failed 的 test/u);
  assert.deepEqual(readFileSync(inputPath), inputBefore);

  const second = assertCliSuccess(runCli(['prepare', '--out', secondOut, '--envelope', inputPath]));
  assert.deepEqual(second, { ...first, out: secondOut });
  assert.deepEqual(readFileSync(secondOut), readFileSync(firstOut));
});

test('CLI check accepts plain JSON and one complete json fence and matches the API exactly', () => {
  const request = makeRequest();
  const result = makeResult(request);
  const expected = uxTask.checkUxResult(request, result);
  const requestPath = writeJson('check-request.json', request);
  const resultPath = writeJson('check-result.json', result);
  const fencedPath = writeNew(
    path.join(RUN_ROOT, 'check-result-fenced.md'),
    `\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``,
  );
  const requestBefore = readFileSync(requestPath);
  const resultBefore = readFileSync(resultPath);

  assert.deepEqual(
    assertCliSuccess(runCli(['check', '--request', requestPath, '--result', resultPath])),
    expected,
  );
  assert.deepEqual(
    assertCliSuccess(runCli(['check', '--result', fencedPath, '--request', requestPath])),
    expected,
  );
  assert.deepEqual(readFileSync(requestPath), requestBefore);
  assert.deepEqual(readFileSync(resultPath), resultBefore);
});

test('CLI propagates reasons for prepare/check errors without creating requested output', () => {
  const ineligible = makeEnvelope();
  ineligible.decision = null;
  const ineligiblePath = writeJson('ineligible-envelope.json', ineligible);
  const ineligibleOut = path.join(RUN_ROOT, 'ineligible-out.txt');
  assertCliFailure(
    runCli(['prepare', '--envelope', ineligiblePath, '--out', ineligibleOut]),
    'NOT_ELIGIBLE',
    ['USER_DECISION_MISSING'],
  );
  assert.equal(existsSync(ineligibleOut), false);

  const mismatch = makeEnvelope();
  const requestEntry = mismatch.request.modules.entries.find((entry) => entry.id === 'UX-CORE');
  requestEntry.sha256 = 'e'.repeat(64);
  mismatch.decision = makeDecision(mismatch.request);
  mismatch.environment = makeEnvironment(mismatch.request);
  mismatch.environment.catalog.entries.find((entry) => entry.id === 'UX-CORE').sha256 = requestEntry.sha256;
  const mismatchPath = writeJson('mismatch-envelope.json', mismatch);
  const mismatchOut = path.join(RUN_ROOT, 'mismatch-out.txt');
  assertCliFailure(
    runCli(['prepare', '--envelope', mismatchPath, '--out', mismatchOut]),
    'MODULE_MISMATCH',
  );
  assert.equal(existsSync(mismatchOut), false);

  const request = makeRequest();
  const requestPath = writeJson('error-request.json', request);
  const stale = makeResult(request);
  stale.requestDigest = '0'.repeat(64);
  const stalePath = writeJson('stale-result.json', stale);
  assertCliFailure(
    runCli(['check', '--request', requestPath, '--result', stalePath]),
    'STALE_RESULT',
  );

  const inconsistentRequest = noPermissionsRequest({ independenceRequired: true });
  const inconsistentResult = makeCombinedInconsistentResult(inconsistentRequest);
  const inconsistentRequestPath = writeJson('inconsistent-request.json', inconsistentRequest);
  const inconsistentResultPath = writeJson('inconsistent-result.json', inconsistentResult);
  assertCliFailure(
    runCli(['check', '--request', inconsistentRequestPath, '--result', inconsistentResultPath]),
    'INCONSISTENT_RESULT',
    COMBINED_REASONS,
  );
});

test('CLI --out is exclusive and OUTPUT_EXISTS preserves the existing bytes', () => {
  const envelopePath = writeJson('exists-envelope.json', makeEnvelope());
  const outputPath = writeNew(path.join(RUN_ROOT, 'already-exists.txt'), 'KEEP-EXISTING-BYTES', { mode: 0o600 });
  const before = readFileSync(outputPath);
  assertCliFailure(
    runCli(['prepare', '--envelope', envelopePath, '--out', outputPath]),
    'OUTPUT_EXISTS',
  );
  assert.deepEqual(readFileSync(outputPath), before);
  assertPosixMode(statSync(outputPath).mode, 0o600);

  const existingDirectory = path.join(RUN_ROOT, 'already-exists-directory');
  mkdirSync(existingDirectory);
  assertCliFailure(
    runCli(['prepare', '--envelope', envelopePath, '--out', existingDirectory]),
    'OUTPUT_EXISTS',
  );
  assert.equal(statSync(existingDirectory).isDirectory(), true);
});

test('CLI rejects unknown, repeated, and missing commands/options as INVALID_ARGUMENT', () => {
  const envelopePath = writeJson('arguments-envelope.json', makeEnvelope());
  const requestPath = writeJson('arguments-request.json', makeRequest());
  const resultPath = writeJson('arguments-result.json', makeResult(makeRequest()));
  const outA = path.join(RUN_ROOT, 'arguments-a.txt');
  const outB = path.join(RUN_ROOT, 'arguments-b.txt');
  const cases = [
    [],
    ['unknown'],
    ['--help', 'extra'],
    ['catalog', '--help'],
    ['prepare', '--help'],
    ['check', '--help'],
    ['catalog', 'extra'],
    ['catalog', '--unknown'],
    ['prepare'],
    ['prepare', '--envelope', envelopePath],
    ['prepare', '--out', outA],
    ['prepare', '--envelope', envelopePath, '--envelope', envelopePath, '--out', outA],
    ['prepare', '--envelope', envelopePath, '--out', outA, '--out', outB],
    ['prepare', '--envelope', envelopePath, '--out'],
    ['prepare', '--envelope', envelopePath, '--out', outA, '--unknown', 'x'],
    ['check'],
    ['check', '--request', requestPath],
    ['check', '--result', resultPath],
    ['check', '--request', requestPath, '--request', requestPath, '--result', resultPath],
    ['check', '--request', requestPath, '--result', resultPath, '--result', resultPath],
    ['check', '--request', requestPath, '--result'],
    ['check', '--request', requestPath, '--result', resultPath, '--unknown'],
  ];
  for (const argv of cases) assertCliFailure(runCli(argv), 'INVALID_ARGUMENT');
  assert.equal(existsSync(outA), false);
  assert.equal(existsSync(outB), false);
});

test('CLI enforces regular valid UTF-8 JSON inputs and the exact 4 MiB ceiling without content echo', () => {
  const envelope = makeEnvelope();
  const compact = Buffer.from(JSON.stringify(envelope), 'utf8');
  assert(compact.length < MAX_INPUT_BYTES);
  const exactPath = writeNew(
    path.join(RUN_ROOT, 'exact-4mib.json'),
    Buffer.concat([compact, Buffer.alloc(MAX_INPUT_BYTES - compact.length, 0x20)]),
  );
  assert.equal(statSync(exactPath).size, MAX_INPUT_BYTES);
  const exactOut = path.join(RUN_ROOT, 'exact-4mib-out.txt');
  assert.equal(
    assertCliSuccess(runCli(['prepare', '--envelope', exactPath, '--out', exactOut])).bytes,
    Buffer.byteLength(uxTask.prepareUxTask(envelope).prompt, 'utf8'),
  );

  const oversizedPath = writeNew(
    path.join(RUN_ROOT, 'oversized.json'),
    Buffer.concat([compact, Buffer.alloc(MAX_INPUT_BYTES + 1 - compact.length, 0x20)]),
  );
  const malformedPath = writeNew(
    path.join(RUN_ROOT, 'malformed.json'),
    '{"secret":"DO_NOT_ECHO_SYNTHETIC_CONTENT"',
  );
  const invalidUtf8Path = writeNew(
    path.join(RUN_ROOT, 'invalid-utf8.json'),
    Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xc3, 0x28, 0x7d]),
  );
  const directoryPath = path.join(RUN_ROOT, 'input-directory');
  mkdirSync(directoryPath);
  const symlinkPath = path.join(RUN_ROOT, 'input-symlink.json');
  symlinkSync(exactPath, symlinkPath);
  const missingPath = path.join(RUN_ROOT, 'missing-input.json');
  const invalids = [oversizedPath, malformedPath, invalidUtf8Path, directoryPath, symlinkPath, missingPath];
  for (const [index, inputPath] of invalids.entries()) {
    const outputPath = path.join(RUN_ROOT, `invalid-input-${index}.txt`);
    const error = assertCliFailure(
      runCli(['prepare', '--envelope', inputPath, '--out', outputPath]),
      'INVALID_ARGUMENT',
    );
    assert.doesNotMatch(error.message, /DO_NOT_ECHO_SYNTHETIC_CONTENT/);
    assert.equal(existsSync(outputPath), false);
  }
});

test('CLI result fences reject any surrounding prose, wrong fence, or multiple fenced objects', () => {
  const request = makeRequest();
  const result = makeResult(request);
  const requestPath = writeJson('fence-request.json', request);
  const json = JSON.stringify(result);
  const files = [
    ['fence-prefix.md', `DO_NOT_ECHO_PREFIX\n\`\`\`json\n${json}\n\`\`\``],
    ['fence-suffix.md', `\`\`\`json\n${json}\n\`\`\`\nDO_NOT_ECHO_SUFFIX`],
    ['fence-wrong.md', `\`\`\`\n${json}\n\`\`\``],
    ['fence-double.md', `\`\`\`json\n${json}\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``],
  ];
  for (const [name, content] of files) {
    const resultPath = writeNew(path.join(RUN_ROOT, name), content);
    const error = assertCliFailure(
      runCli(['check', '--request', requestPath, '--result', resultPath]),
      'INVALID_ARGUMENT',
    );
    assert.doesNotMatch(error.message, /DO_NOT_ECHO_PREFIX|DO_NOT_ECHO_SUFFIX/);
  }
});

test.after(() => {
  rmSync(RUN_ROOT, { recursive: true, force: true, maxRetries: 5 });
});
