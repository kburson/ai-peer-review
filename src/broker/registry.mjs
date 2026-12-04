import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalProjection, inspectReviewAuthority } from '../protocol/service.mjs';
import { reserveCollateral } from '../collateral/responses.mjs';
import { resolveReviewPaths } from '../collateral/paths.mjs';

import {
  assertCollateralCompatible,
  readRuntimeCompatibility,
} from '../protocol/compatibility.mjs';
import { AprError } from '../errors.mjs';
import { atomicCreate } from '../protocol/store.mjs';
import { verifyRuntimeImage } from './runtime-image.mjs';
import {
  isHistoricalRuntimeReference,
  isInstalledRuntimeReference,
  matchesInstalledRuntime,
  sameRuntimeReference,
} from './installed-runtime.mjs';

const REGISTRATION_SCHEMA = 'ai-peer-review.broker-registration/v1';
const DIGEST_RE = /^[a-f0-9]{64}$/;
const REGISTRATION_FIELDS = [
  'created_at',
  'project_digest',
  'project_root',
  'request_digest',
  'review_id',
  'runtime',
  'schema',
  'workspace',
];
const RUNTIME_FIELDS = ['digest', 'entrypoint', 'nodeExecutable', 'root'];

export function readStartupJournal(workspace) {
  const file = path.join(workspace, 'startup-request.json');
  if (!lstatExists(file)) return null;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('unsafe journal');
    const journal = JSON.parse(readFileSync(file, 'utf8'));
    assertCollateralCompatible({
      manifest: readRuntimeCompatibility(),
      operation: 'read',
      metadata: [{ contract: 'startup', schema: journal?.schema }],
    });
    const fields = [
      'schema',
      'request_digest',
      'request',
      'workspace',
      'review_id',
      'runtime',
      'versions',
      'descriptor',
      'stage',
      ...(Object.hasOwn(journal, 'registration_file') ? ['registration_file'] : []),
      ...(Object.hasOwn(journal, 'created_at') ? ['created_at'] : []),
      ...(Object.hasOwn(journal, 'provider_operation') ? ['provider_operation'] : []),
    ].sort();
    if (
      !exactFields(journal, fields) ||
      journal.schema !== 'ai-peer-review.startup-request/v1' ||
      (Object.hasOwn(journal, 'created_at') &&
        (!Number.isFinite(Date.parse(journal.created_at)) ||
          new Date(journal.created_at).toISOString() !== journal.created_at)) ||
      ![
        'reserved',
        'authority',
        'registered',
        'launch-pending',
        'outcome-unknown',
        'launched',
        'manual',
      ].includes(journal.stage) ||
      journal.request_digest !==
        createHash('sha256').update(canonicalProjection(journal.request)).digest('hex') ||
      (Object.hasOwn(journal, 'provider_operation') &&
        (!exactFields(journal.provider_operation, [
          'intent_digest',
          'operation_id',
          'session_fingerprint',
          'status',
        ]) ||
          !/^launch:[a-f0-9]{64}$/.test(journal.provider_operation.operation_id) ||
          !/^sha256:[a-f0-9]{64}$/.test(journal.provider_operation.intent_digest) ||
          !['reserved', 'acknowledged', 'not-submitted', 'outcome-unknown'].includes(
            journal.provider_operation.status
          ) ||
          (journal.provider_operation.session_fingerprint !== null &&
            !/^sha256:[a-f0-9]{64}$/.test(journal.provider_operation.session_fingerprint)))) ||
      journal.workspace !== realpathSync(workspace) ||
      journal.review_id !== path.basename(workspace) ||
      canonicalProjection(journal.descriptor) !==
        canonicalProjection(journal.request.startup.runtime)
    )
      throw new Error('journal authority');
    return journal;
  } catch (cause) {
    if (cause?.code === 'APR_REVIEW_RUNTIME_UNSUPPORTED') throw cause;
    authorityFailure(
      'Startup journal is unreadable or contradicts its reserved request.',
      { file },
      cause
    );
  }
}

export function startupEvidence(workspace, state) {
  workspace = realpathSync(workspace);
  const file = path.join(workspace, 'startup-request.json');
  if (!lstatExists(file)) {
    const root = state.protocol.startup?.context?.repository_root;
    const registration =
      root &&
      path.join(
        root,
        '.scratch',
        'peer-review',
        'broker',
        'registrations',
        `${state.protocol.review_id}.json`
      );
    // A durable registration makes this a transaction, not historical history.
    // Even damaged registration bytes must not turn missing evidence into permission.
    if (registration && lstatExists(registration))
      authorityFailure('Registered review is missing its startup journal.', { file, registration });
    return null;
  }
  if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink())
    authorityFailure('Startup journal is not an owned regular file.', { file });
  const journal = readStartupJournal(workspace);
  const initial = JSON.parse(
    readFileSync(path.join(workspace, 'events.jsonl'), 'utf8').split('\n')[0]
  );
  const digest = createHash('sha256').update(canonicalProjection(initial.payload)).digest('hex');
  if (
    journal.schema !== 'ai-peer-review.startup-request/v1' ||
    journal.request_digest !== digest ||
    journal.workspace !== workspace ||
    journal.review_id !== state.protocol.review_id ||
    canonicalProjection(journal.descriptor) !== canonicalProjection(state.protocol.startup.runtime)
  )
    authorityFailure('Startup journal contradicts review authority.', { file });
  const records = {};
  for (const kind of ['fence', 'suspension']) {
    const fenceFile = path.join(workspace, `manual-${kind}.json`);
    let fence = null;
    if (lstatExists(fenceFile)) {
      if (!lstatSync(fenceFile).isFile() || lstatSync(fenceFile).isSymbolicLink())
        authorityFailure('Manual fence is not an owned regular file.', { fenceFile });
      try {
        fence = JSON.parse(readFileSync(fenceFile, 'utf8'));
      } catch {
        authorityFailure('Manual fence is unreadable.', { fenceFile });
      }
      if (
        fence.schema !== `ai-peer-review.manual-${kind}/v1` ||
        fence.request_digest !== digest ||
        fence.review_id !== state.protocol.review_id ||
        !Number.isSafeInteger(fence.event_revision) ||
        fence.event_revision > state.protocol.revision ||
        fence.event_revision < 1
      )
        authorityFailure('Manual fence contradicts review authority.', { fenceFile });
    }
    records[kind] = fence;
  }
  return {
    journal,
    recovery: {
      request_digest: digest,
      stage: journal.stage,
      fenced: records.fence !== null,
      suspending: records.suspension !== null && records.fence === null,
      event_revision: state.protocol.revision,
      reconciliation_command: `peer-review broker reconcile '${workspace.replaceAll("'", "'\\''")}'`,
    },
  };
}

export function inspectStartupAuthority({ workspace, project } = {}) {
  if (workspace === null) {
    if (!project || reviewWorkspaces(project).length) return { status: 'recovery-required' };
    return { status: 'clear', event_authority: 'exact', output_reservation: 'exact' };
  }
  const journalFile = path.join(workspace, 'startup-request.json');
  const eventFile = path.join(workspace, 'events.jsonl');
  if (!existsSync(eventFile)) {
    if (!existsSync(journalFile)) return { status: 'absent' };
    const journal = readStartupJournal(workspace);
    if (
      journal.stage === 'reserved' &&
      journal.workspace === workspace &&
      journal.request_digest ===
        createHash('sha256').update(canonicalProjection(journal.request)).digest('hex')
    )
      return { status: 'absent' };
    return { status: 'recovery-required' };
  }
  const { state } = inspectReviewAuthority(workspace);
  if (!state.protocol.startup?.runtime || state.protocol.startup.runtime.ownership !== 'broker')
    return { status: 'absent' };
  const evidence = startupEvidence(workspace, state);
  const terminal = [
    'accepted',
    'accepted-uncommitted',
    'accepted-over-objections',
    'accepted-over-objections-uncommitted',
    'abandoned',
    'superseded',
  ].includes(state.protocol.state);
  const reserved = existsSync(path.join(workspace, 'collateral-reservation.json'));
  if (!evidence) return { status: 'recovery-required' };
  if (!reserved && !terminal) {
    const { journal } = evidence;
    if (
      journal.stage === 'reserved' &&
      isInstalledRuntimeReference(journal.runtime) &&
      !matchesInstalledRuntime(journal.runtime)
    )
      return { status: 'runtime-changed-before-registration' };
    return { status: 'recovery-required' };
  }
  const context = state.protocol.startup.context;
  const paths = resolveReviewPaths({
    root: context.repository_root,
    reviewsRoot: context.reviews_root,
    reviewPathTemplate: context.review_path_template,
    issue: context.issue,
    kind: context.artifact_kind,
    name: context.artifact_name,
    date: context.review_date,
    reviewId: context.review_id,
    recordId: context.record_id ?? context.review_id,
  });
  if (reserved) reserveCollateral({ ...state, paths }, { write: false });
  return {
    status: terminal ? 'terminal' : 'active',
    review_id: state.protocol.review_id,
    workspace,
    event_authority: 'exact',
    output_reservation: 'exact',
    request_digest: evidence.recovery.request_digest,
    runtime: evidence.journal.runtime,
    runtime_digest: evidence.journal.runtime?.digest,
  };
}

function failure(code, message, recovery, details = {}, cause) {
  const error = new AprError(code, message, { recovery, details });
  if (cause !== undefined) error.cause = cause;
  return error;
}

function contained(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function physicalDirectory(directory, code, label) {
  let status;
  try {
    status = lstatSync(directory);
  } catch (cause) {
    throw failure(
      code,
      `${label} is missing or unreadable.`,
      'Restore the exact non-symlink project-owned directory and retry.',
      { directory },
      cause
    );
  }
  if (!status.isDirectory() || status.isSymbolicLink() || realpathSync(directory) !== directory) {
    throw failure(
      code,
      `${label} is not its canonical physical directory.`,
      'Use the exact non-symlink project-owned directory and retry.',
      { directory }
    );
  }
}

function inspectOwnedDirectoryChain(root, target, code, label) {
  physicalDirectory(root, code, 'Project root');
  if (target !== root && !contained(root, target)) {
    throw failure(
      code,
      `${label} is outside the project root.`,
      'Use the exact project-owned path.',
      { root, target }
    );
  }
  const segments = path.relative(root, target).split(path.sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (!existsSync(current)) break;
    physicalDirectory(current, code, label);
  }
}

function ensureOwnedDirectoryChain(root, target, code, label) {
  inspectOwnedDirectoryChain(root, target, code, label);
  const segments = path.relative(root, target).split(path.sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (!existsSync(current)) mkdirSync(current, { mode: 0o700 });
    physicalDirectory(current, code, label);
  }
}

function canonicalProject(project) {
  if (
    !project ||
    !DIGEST_RE.test(project.digest ?? '') ||
    typeof project.physicalRoot !== 'string' ||
    !path.isAbsolute(project.physicalRoot) ||
    path.resolve(project.physicalRoot) !== project.physicalRoot
  ) {
    throw failure(
      'APR_BROKER_REGISTRATION_INVALID',
      'Project identity is incomplete or noncanonical.',
      'Recompute the exact canonical project identity and retry registration.'
    );
  }
  physicalDirectory(project.physicalRoot, 'APR_BROKER_REGISTRATION_INVALID', 'Project root');
  return project;
}

function registrationRoot(project, store, { recovery = false } = {}) {
  const expected = path.join(
    project.physicalRoot,
    '.scratch',
    'peer-review',
    'broker',
    'registrations'
  );
  const actual = path.resolve(typeof store === 'string' ? store : (store?.root ?? ''));
  if (actual !== expected) {
    throw failure(
      'APR_BROKER_REGISTRATION_INVALID',
      'Registration store is outside the project-local broker authority path.',
      `Use the exact project-owned registration directory: ${expected}`,
      { expected, actual }
    );
  }
  inspectOwnedDirectoryChain(
    project.physicalRoot,
    actual,
    recovery ? 'APR_BROKER_REGISTRATION_RECOVERY_REQUIRED' : 'APR_BROKER_REGISTRATION_INVALID',
    'Registration store'
  );
  return actual;
}

function canonicalWorkspace(project, workspace) {
  if (
    typeof workspace !== 'string' ||
    !path.isAbsolute(workspace) ||
    path.resolve(workspace) !== workspace
  ) {
    throw failure(
      'APR_BROKER_REGISTRATION_INVALID',
      'Review workspace must be a canonical absolute path.',
      'Use the exact project-owned review workspace path.',
      { workspace }
    );
  }
  const reviewRoot = path.join(project.physicalRoot, '.scratch', 'peer-review', 'reviews');
  if (!contained(reviewRoot, workspace) && !transactionWorkspace(project, workspace)) {
    throw failure(
      'APR_BROKER_REGISTRATION_INVALID',
      'Review workspace is outside the project-owned review root.',
      'Use the exact project-owned review workspace path.',
      { workspace }
    );
  }
  let status;
  try {
    status = lstatSync(workspace);
  } catch (cause) {
    throw failure(
      'APR_BROKER_REGISTRATION_INVALID',
      'Review workspace is missing or unreadable.',
      'Restore the exact review workspace before registration.',
      { workspace },
      cause
    );
  }
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw failure(
      'APR_BROKER_REGISTRATION_INVALID',
      'Review workspace is not an owned directory.',
      'Use the exact non-symlink project review workspace.',
      { workspace }
    );
  }
  if (realpathSync(workspace) !== workspace) {
    throw failure(
      'APR_BROKER_REGISTRATION_INVALID',
      'Review workspace has a symbolic-link or noncanonical ancestor.',
      'Use the exact non-symlink project review workspace.',
      { workspace }
    );
  }
  const reviewId = path.basename(workspace);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(reviewId)) {
    throw failure(
      'APR_BROKER_REGISTRATION_INVALID',
      'Review workspace name cannot serve as a durable review ID.',
      'Use the sealed safe review ID as the workspace basename.',
      { reviewId }
    );
  }
  return { workspace, reviewId };
}

function transactionWorkspace(project, workspace) {
  const root = path.join(project.physicalRoot, '.scratch', 'peer-review');
  if (
    path.dirname(workspace) !== root ||
    ['broker', 'runtimes', 'reviews'].includes(path.basename(workspace))
  )
    return false;
  const file = path.join(workspace, 'startup-request.json');
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const journal = JSON.parse(readFileSync(file, 'utf8'));
    assertCollateralCompatible({
      manifest: readRuntimeCompatibility(),
      operation: 'read',
      metadata: [{ contract: 'startup', schema: journal?.schema }],
    });
    return (
      journal.schema === 'ai-peer-review.startup-request/v1' &&
      journal.workspace === workspace &&
      journal.review_id === path.basename(workspace)
    );
  } catch {
    return false;
  }
}

function canRegisterRuntime(runtime) {
  return isInstalledRuntimeReference(runtime)
    ? matchesInstalledRuntime(runtime)
    : verifyRuntimeImage(runtime);
}

function runtimeRecord(runtime) {
  if (!runtime)
    throw failure(
      'APR_BROKER_RUNTIME_MISSING',
      'The review has no runtime reference.',
      'Preserve the review evidence and start a new review sequence.'
    );
  return Object.freeze({
    root: runtime.root,
    entrypoint: runtime.entrypoint,
    nodeExecutable: runtime.nodeExecutable,
    digest: runtime.digest,
  });
}

function stableFields(registration) {
  return {
    schema: registration.schema,
    review_id: registration.review_id,
    project_digest: registration.project_digest,
    project_root: registration.project_root,
    workspace: registration.workspace,
    request_digest: registration.request_digest,
    runtime: registration.runtime,
  };
}

function sameRegistration(left, right) {
  return (
    validRegistrationShape(left) &&
    JSON.stringify(stableFields(left)) === JSON.stringify(stableFields(right))
  );
}

function exactFields(value, fields) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join('\n') === fields.join('\n')
  );
}

export function validRegistrationShape(registration) {
  if (
    !exactFields(registration, REGISTRATION_FIELDS) ||
    !exactFields(registration.runtime, RUNTIME_FIELDS) ||
    registration.schema !== REGISTRATION_SCHEMA ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(registration.review_id ?? '') ||
    !DIGEST_RE.test(registration.project_digest ?? '') ||
    !DIGEST_RE.test(registration.request_digest ?? '') ||
    !/^sha256:[a-f0-9]{64}$/.test(registration.runtime.digest ?? '')
  ) {
    return false;
  }
  try {
    return new Date(registration.created_at).toISOString() === registration.created_at;
  } catch {
    return false;
  }
}

function readRegistration(file) {
  let value;
  try {
    const status = lstatSync(file);
    if (!status.isFile() || status.isSymbolicLink()) return null;
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (cause) {
    throw failure(
      'APR_BROKER_REGISTRATION_RECOVERY_REQUIRED',
      'A durable broker registration is unreadable or malformed.',
      'Fence broker automation, preserve the registration bytes, and reconcile them against exact review authority.',
      { file },
      cause
    );
  }
  return value;
}

function result(registration, file) {
  return Object.freeze({
    ...registration,
    runtime: Object.freeze({ ...registration.runtime }),
    registration_file: file,
  });
}

function registrationConflict(file, existing, requested) {
  throw failure(
    'APR_BROKER_REGISTRATION_CONFLICT',
    'Review ID is already bound to different immutable registration evidence.',
    'Preserve the existing registration, inspect its exact request digest, workspace, and runtime image, then use explicit recovery.',
    {
      file,
      existing_request_digest: existing?.request_digest ?? null,
      requested_request_digest: requested.request_digest,
    }
  );
}

export function registerReview(input, store) {
  return writeRegistration(input, store);
}

function writeRegistration(
  { project, requestDigest, workspace, runtime } = {},
  store,
  restoringExactAuthority = false
) {
  const identity = canonicalProject(project);
  if (!DIGEST_RE.test(requestDigest ?? '')) {
    throw failure(
      'APR_BROKER_REGISTRATION_INVALID',
      'Review request digest is invalid.',
      'Use the exact lowercase SHA-256 digest of the sealed startup request.',
      { requestDigest }
    );
  }
  const location = canonicalWorkspace(identity, workspace);
  const root = registrationRoot(identity, store);
  const runtimeValue = runtimeRecord(runtime);
  const registration = {
    schema: REGISTRATION_SCHEMA,
    review_id: location.reviewId,
    project_digest: identity.digest,
    project_root: identity.physicalRoot,
    workspace: location.workspace,
    request_digest: requestDigest,
    runtime: runtimeValue,
    created_at:
      typeof store?.now === 'function'
        ? new Date(store.now()).toISOString()
        : new Date().toISOString(),
  };
  const file = path.join(root, `${location.reviewId}.json`);
  ensureOwnedDirectoryChain(
    identity.physicalRoot,
    root,
    'APR_BROKER_REGISTRATION_INVALID',
    'Registration store'
  );
  if (lstatExists(file)) {
    const existing = readRegistration(file);
    if (!sameRegistration(existing, registration))
      registrationConflict(file, existing, registration);
    return result(existing, file);
  }
  const historicalReference =
    restoringExactAuthority &&
    (isInstalledRuntimeReference(runtime) ||
      isHistoricalRuntimeReference(runtime, identity.physicalRoot, requestDigest));
  if (!historicalReference && !canRegisterRuntime(runtime))
    throw failure(
      'APR_BROKER_RUNTIME_MISSING',
      'The runtime reference cannot be verified for a new registration.',
      'Preserve the existing review evidence and start a new review sequence.'
    );
  try {
    const payload = `${JSON.stringify(registration)}\n`;
    atomicCreate(file, payload);
    inspectOwnedDirectoryChain(
      identity.physicalRoot,
      root,
      'APR_BROKER_REGISTRATION_INVALID',
      'Registration store'
    );
    if (readFileSync(file, 'utf8') !== payload) registrationConflict(file, null, registration);
  } catch (cause) {
    if (cause?.code !== 'APR_OUTPUT_COLLISION') throw cause;
    const existing = readRegistration(file);
    if (!sameRegistration(existing, registration))
      registrationConflict(file, existing, registration);
    return result(existing, file);
  }
  return result(registration, file);
}

function lstatExists(file) {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function ownedRegistration(project, root, file, registration) {
  if (
    !validRegistrationShape(registration) ||
    registration.project_digest !== project.digest ||
    registration.project_root !== project.physicalRoot ||
    typeof registration.review_id !== 'string' ||
    file !== path.join(root, `${registration.review_id}.json`) ||
    typeof registration.workspace !== 'string'
  ) {
    return false;
  }
  const reviewRoot = path.join(project.physicalRoot, '.scratch', 'peer-review', 'reviews');
  return (
    (contained(reviewRoot, registration.workspace) ||
      transactionWorkspace(project, registration.workspace)) &&
    path.basename(registration.workspace) === registration.review_id
  );
}

function reviewWorkspaces(project) {
  const root = path.join(project.physicalRoot, '.scratch', 'peer-review', 'reviews');
  const scratch = path.dirname(root);
  const transactions = lstatExists(scratch)
    ? readdirSync(scratch, { withFileTypes: true })
        .filter(
          (entry) => entry.isDirectory() && !['reviews', 'broker', 'runtimes'].includes(entry.name)
        )
        .map((entry) => path.join(scratch, entry.name))
        .filter(
          (workspace) =>
            existsSync(path.join(workspace, 'startup-request.json')) ||
            existsSync(path.join(workspace, 'events.jsonl'))
        )
    : [];
  if (!lstatExists(root)) return transactions;
  let status;
  try {
    status = lstatSync(root);
  } catch (cause) {
    throw failure(
      'APR_BROKER_REGISTRATION_RECOVERY_REQUIRED',
      'Project review root cannot be inspected safely.',
      'Fence broker automation, preserve project scratch evidence, and restore exact read access.',
      { root },
      cause
    );
  }
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw failure(
      'APR_BROKER_REGISTRATION_RECOVERY_REQUIRED',
      'Project review root is not an owned directory.',
      'Fence broker automation and restore the exact non-symlink project review root.',
      { root }
    );
  }
  return [
    ...transactions,
    ...readdirSync(root, { withFileTypes: true })
      .filter(
        (entry) => entry.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(entry.name)
      )
      .map((entry) => path.join(root, entry.name))
      .filter((workspace) => {
        const entry = lstatSync(workspace);
        return entry.isDirectory() && !entry.isSymbolicLink();
      })
      .sort(),
  ];
}

export function inspectOfflineRecoveryCandidates(project) {
  const candidates = [];
  const unverifiable = [];
  let workspaces;
  try {
    workspaces = reviewWorkspaces(project);
  } catch (error) {
    return Object.freeze({
      candidates: Object.freeze([]),
      unverifiable: Object.freeze([
        Object.freeze({ workspace: null, code: error?.code ?? 'APR_BROKER_STALE' }),
      ]),
    });
  }
  const registrationRootPath = path.join(
    project.physicalRoot,
    '.scratch',
    'peer-review',
    'broker',
    'registrations'
  );
  for (const workspace of workspaces) {
    const registrationFile = path.join(registrationRootPath, `${path.basename(workspace)}.json`);
    try {
      const authority = inspectStartupAuthority({ project, workspace });
      if (authority.status === 'runtime-changed-before-registration')
        throw failure(
          'APR_RUNTIME_CHANGED',
          'The installed runtime changed before this review registered.',
          'Preserve the existing review evidence and start a new sequence in a distinct reviews root.'
        );
      if (authority.status !== 'active' && authority.status !== 'terminal')
        throw failure(
          'APR_BROKER_REGISTRATION_RECOVERY_REQUIRED',
          'Startup authority is incomplete.',
          'Preserve the review and broker evidence.'
        );
      const journal = readStartupJournal(workspace);
      if (!journal?.runtime)
        throw failure(
          'APR_BROKER_RUNTIME_MISSING',
          'The review has no runtime reference.',
          'Preserve the existing review evidence and start a new review sequence.'
        );
      let registration = null;
      if (lstatExists(registrationFile)) {
        registration = readRegistration(registrationFile);
        if (
          !ownedRegistration(project, registrationRootPath, registrationFile, registration) ||
          registration.request_digest !== authority.request_digest ||
          !sameRuntimeReference(registration.runtime, journal.runtime) ||
          registration.workspace !== workspace
        )
          throw failure(
            'APR_BROKER_REGISTRATION_RECOVERY_REQUIRED',
            'Registration contradicts startup authority.',
            'Preserve and inspect the exact registration.'
          );
      }
      if (
        !isInstalledRuntimeReference(journal.runtime) &&
        !isHistoricalRuntimeReference(
          journal.runtime,
          project.physicalRoot,
          journal.request_digest
        ) &&
        !verifyRuntimeImage(journal.runtime)
      )
        throw failure(
          'APR_BROKER_RUNTIME_MISSING',
          'The review runtime reference is invalid.',
          'Preserve the existing review evidence and start a new review sequence.'
        );
      const createdAt = journal.created_at ?? registration?.created_at ?? null;
      candidates.push(
        Object.freeze({
          review_id: path.basename(workspace),
          workspace,
          stage: journal.stage,
          runtime_digest: journal.runtime.digest,
          created_at: createdAt,
          chronology: createdAt === null ? 'unknown' : 'authenticated',
          mixed_image_recovery: 'unverified',
          ranking_reason:
            createdAt === null
              ? 'verified authority; chronology unknown'
              : 'recent authenticated startup',
          verified: true,
          command: `peer-review broker reconcile '${workspace.replaceAll("'", "'\\''")}' --json`,
        })
      );
    } catch (error) {
      unverifiable.push(
        Object.freeze({
          workspace,
          code: error?.code ?? 'APR_BROKER_REGISTRATION_RECOVERY_REQUIRED',
        })
      );
    }
  }
  candidates.sort((left, right) => {
    if (left.created_at !== null && right.created_at === null) return -1;
    if (right.created_at !== null && left.created_at === null) return 1;
    if (left.created_at !== right.created_at) return left.created_at < right.created_at ? 1 : -1;
    return (
      left.runtime_digest.localeCompare(right.runtime_digest) ||
      left.workspace.localeCompare(right.workspace)
    );
  });
  return Object.freeze({
    candidates: Object.freeze(candidates),
    unverifiable: Object.freeze(unverifiable),
  });
}

function authorityFailure(message, details = {}, cause) {
  throw failure(
    'APR_BROKER_REGISTRATION_RECOVERY_REQUIRED',
    message,
    'Fence broker automation, preserve registration, event, and output-reservation evidence, then reconcile their exact values manually.',
    details,
    cause
  );
}

async function inspectWorkspaceAuthority(inspectAuthority, project, workspace, registration) {
  try {
    return await inspectAuthority({
      project,
      reviewId: workspace === null ? null : path.basename(workspace),
      workspace,
      registration,
    });
  } catch (cause) {
    authorityFailure(
      'Review authority could not be inspected for a contained workspace.',
      { workspace },
      cause
    );
  }
}

export async function reconcileRegistrations({
  project,
  store,
  inspectAuthority,
  isPreserved = () => false,
  isPreservedRegistration = () => false,
} = {}) {
  const identity = canonicalProject(project);
  const root = registrationRoot(identity, store, { recovery: true });
  if (typeof inspectAuthority !== 'function') {
    throw failure(
      'APR_BROKER_REGISTRATION_RECOVERY_REQUIRED',
      'Registration reconciliation has no review-authority inspector.',
      'Fence broker automation and retry with the exact event and output-reservation authority inspector.'
    );
  }
  const registrations = new Map();
  if (lstatExists(root)) {
    const storeStatus = lstatSync(root);
    if (!storeStatus.isDirectory() || storeStatus.isSymbolicLink()) {
      authorityFailure('Project registration store is not an owned directory.', { root });
    }
    let names;
    try {
      names = readdirSync(root)
        .filter((name) => name.endsWith('.json'))
        .sort();
    } catch (cause) {
      authorityFailure('Project registration store cannot be enumerated safely.', { root }, cause);
    }
    for (const name of names) {
      const file = path.join(root, name);
      const registration = readRegistration(file);
      if (!registration) continue;
      if (isPreservedRegistration(file)) {
        if (
          !validRegistrationShape(registration) ||
          file !== path.join(root, registration.review_id + '.json')
        )
          authorityFailure('Historical registration has an invalid closed identity.', { file });
        registrations.set(registration.review_id, { ...registration, registration_file: file });
        continue;
      }
      const claimsProject =
        registration.project_digest === identity.digest ||
        registration.project_root === identity.physicalRoot;
      if (claimsProject && !validRegistrationShape(registration)) {
        authorityFailure('Claimed project registration is outside the closed record schema.', {
          file,
        });
      }
      if (!ownedRegistration(identity, root, file, registration)) {
        if (claimsProject) {
          authorityFailure('Claimed project registration contradicts canonical project identity.', {
            file,
          });
        }
        continue;
      }
      if (!lstatExists(registration.workspace)) {
        authorityFailure('Durable registration references a missing review workspace.', { file });
      }
      physicalDirectory(
        registration.workspace,
        'APR_BROKER_REGISTRATION_RECOVERY_REQUIRED',
        'Registered review workspace'
      );
      if (!isPreserved(registration.workspace)) runtimeRecord(registration.runtime);
      registrations.set(registration.review_id, result(registration, file));
    }
  }
  const workspaces = new Set(reviewWorkspaces(identity));
  for (const registration of registrations.values()) workspaces.add(registration.workspace);
  if (workspaces.size === 0) {
    const authority = await inspectWorkspaceAuthority(inspectAuthority, identity, null, null);
    if (
      authority?.status !== 'clear' ||
      authority.event_authority !== 'exact' ||
      authority.output_reservation !== 'exact'
    ) {
      authorityFailure('Absent project scratch does not prove that no operation is outstanding.', {
        status: authority?.status ?? null,
      });
    }
    return Object.freeze([]);
  }
  const reconciled = [];
  for (const workspace of [...workspaces].sort()) {
    const reviewId = path.basename(workspace);
    const candidate = registrations.get(reviewId);
    const registration = candidate?.workspace === workspace ? candidate : null;
    if (isPreserved(workspace)) {
      if (registration) reconciled.push(registration);
      continue;
    }
    const authority = await inspectWorkspaceAuthority(
      inspectAuthority,
      identity,
      workspace,
      registration
    );
    if (
      registration === null &&
      ['absent', 'runtime-changed-before-registration'].includes(authority?.status)
    )
      continue;
    if (!['active', 'terminal'].includes(authority?.status)) {
      authorityFailure('Contained review workspace has missing or ambiguous authority.', {
        workspace,
        status: authority?.status ?? null,
      });
    }
    if (authority.event_authority !== 'exact' || authority.output_reservation !== 'exact') {
      authorityFailure('Review event or output-reservation authority is incomplete.', {
        workspace,
      });
    }
    if (
      (authority.review_id !== undefined && authority.review_id !== reviewId) ||
      (authority.workspace !== undefined && authority.workspace !== workspace)
    ) {
      authorityFailure('Observed review authority identifies a different workspace.', {
        workspace,
      });
    }
    let current = registration;
    if (current === null) {
      if (
        !DIGEST_RE.test(authority.request_digest ?? '') ||
        !authority.runtime ||
        authority.runtime_digest !== authority.runtime.digest
      ) {
        authorityFailure('Missing registration cannot be rebuilt from incomplete exact evidence.', {
          workspace,
        });
      }
      current = writeRegistration(
        {
          project: identity,
          requestDigest: authority.request_digest,
          workspace,
          runtime: authority.runtime,
        },
        store,
        true
      );
    }
    for (const [field, expected] of [
      ['request_digest', current.request_digest],
      ['runtime_digest', current.runtime.digest],
    ]) {
      if (authority[field] !== expected) {
        authorityFailure('Durable registration contradicts observed review authority.', {
          file: current.registration_file,
          field,
          expected,
          actual: authority[field] ?? null,
        });
      }
    }
    if (authority.runtime && !sameRuntimeReference(current.runtime, authority.runtime))
      authorityFailure(
        'Durable registration contradicts the runtime reference in review authority.',
        {
          file: current.registration_file,
          workspace,
        }
      );
    reconciled.push(current);
  }
  return Object.freeze(reconciled);
}
