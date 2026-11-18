import { randomUUID } from 'node:crypto'

import { Prisma, type PrismaClient } from '../../../../generated/prisma-v2/index.js'

import type {
  ClaimedPublicOperationRecord,
  PublicOperationLeaseCommand,
  PublicOperationListQuery,
  PublicOperationPersistenceResult,
  PublicOperationRecord,
  PublicOperationRepository,
  PublicOperationCreationContext,
  ResumeWaitingPublicOperationCommand,
} from '../../application/ports/public-operation-repository.ts'
import { DomainError } from '../../domain/errors.ts'
import { evaluatePerceptionSourceAnalysisRights } from '../../domain/perception-source-rights.ts'
import { calculateCanonicalHash, stableSerialize } from '../../domain/canonical-hash.ts'
import { createRenderInputPayload } from '../../domain/render-input-payload.ts'
import type { RecipeParameterCipher } from '../../application/ports/recipe-parameter-cipher.ts'
import {
  assertSyntheticProductionRenderContext,
  type SyntheticProductionRenderContext,
} from '../../domain/synthetic-production-render.ts'
import { renderInputCipherContext } from '../security/recipe-parameter-cipher.ts'
import { createApiAccessAuditContext, type ApiAccessAuditContext } from '../../domain/api-access-control.ts'
import {
  hydrateLongFormIndexWorkflow,
  type LongFormIndexWorkflow,
} from '../../domain/long-form-index-workflow.ts'
import { parseCommandImpact } from '../../domain/command-impact.ts'
import { createPublicOperationStatusEvents, createPublicOperationProgressEvents } from '../../domain/public-operation-event.ts'
import type { RenderColorPipelineBinding } from '../../application/resolve-render-color-pipelines.ts'
import type { WorkspaceMemberRole } from '../../domain/workspace-member.ts'
import {
  advancePublicOperationPhase,
  assertPublicOperation,
  cancelPublicOperation,
  cancellationInstant,
  isTerminalPublicOperation,
  rehydratePublicOperation,
  retryPublicOperation,
  retryOrFailPublicOperation,
  resumeWaitingPublicOperation,
  requiresArtifactRenderCheckpoint,
  startPublicOperationAttempt,
  succeedPublicOperation,
  waitPublicOperation,
  type PublicOperation,
  type PublicOperationError,
  type PublicOperationResult,
  type PublicOperationRunningPhase,
} from '../../domain/public-operation.ts'
import {
  projectStatusTransitionPath,
  projectStatusTransitionSources,
} from '../../domain/project.ts'
import { resolveStrategicObjective } from '../../domain/strategic-objective.ts'
import { bindDirectorObjective } from '../../domain/strategic-objective.ts'
import { parseDesiredAction } from '../../domain/desired-action.ts'
import { hydrateAssetRights } from './asset-rights-repository.ts'
import { readDirectorInheritanceWalk } from './director-run-inheritance.ts'
import { directorRunInheritanceEquals, parseDirectorRunInheritance } from '../../domain/director-run-inheritance.ts'
import { materializeManualEditPlan } from '../../domain/manual-editing.ts'
import { legacyProxyBelongsToOutput, readSafeReusableProxyReceipt } from './proxy-reuse-safety.ts'
import { assertInlineProxySourceAuthority, lockProxySourceArtifacts } from './proxy-source-authority.ts'
import { requirePersistedOutputConsumptionV3 } from './output-state-consumption.ts'
import { editPlanReferencesSource } from './perception-producer-request-context-repository.ts'
import { lockProducerPublishProject, lockProducerPublishSource, producerPublishClock } from './producer-publish-fence.ts'
import {
  persistPublicEvents,
  type PublicEventOutboxTransaction,
} from './public-event-outbox.ts'
import { pauseBeforeLostRaceRetry } from './idempotency-record-persistence.ts'

export type StoredOperation = Prisma.V2PublicOperationGetPayload<{
  include: {
    artifactRender: {
      include: {
        manifest: { select: { artifactId: true } }
        artifact: { select: { sha256: true; byteSize: true; container: true } }
        authorization: {
          select: {
            artifactId: true
            manifestId: true
            inputHash: true
            clientId: true
            actorContextHash: true
            status: true
          }
        }
      }
    }
    mediaIngest: true
    projectProxyRender: true
    projectFinalExport: true
    sourceCleanupPlan: true
    longFormIndexWorkflow: true
    projectDirectorRun: { include: { directorRun: true } }
    perceptionProducerOperation: true
    temporalProducerOperation: true
    faceProducerOperation: true
    syntheticProductionRender: true
  }
}>

export const OPERATION_INCLUDE = {
  artifactRender: {
    include: {
      manifest: { select: { artifactId: true } },
      artifact: { select: { sha256: true, byteSize: true, container: true } },
      authorization: {
        select: {
          artifactId: true,
          manifestId: true,
          inputHash: true,
          clientId: true,
          actorContextHash: true,
          status: true,
        },
      },
    },
  },
  mediaIngest: true,
  projectProxyRender: true,
  projectFinalExport: true,
  sourceCleanupPlan: true,
  longFormIndexWorkflow: true,
  projectDirectorRun: { include: { directorRun: true } },
  perceptionProducerOperation: true,
  temporalProducerOperation: true,
  faceProducerOperation: true,
  syntheticProductionRender: true,
} as const

const SHA256_PATTERN = /^[a-f0-9]{64}$/
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/

function validDirectorObjectiveBinding(input: {
  baseObjective: string
  objective: string
  objectiveVersion: number
  rubricRef: string
}): boolean {
  try {
    resolveStrategicObjective(input.baseObjective)
    const objective = resolveStrategicObjective(input.objective)
    return Number.isSafeInteger(input.objectiveVersion) &&
      input.objectiveVersion >= 1 &&
      input.rubricRef === `${objective.rubricId}/v1`
  } catch {
    return false
  }
}

function validColorPipelineBindings(value: unknown): value is readonly RenderColorPipelineBinding[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 128 &&
    new Set(value.map((item) => item?.sourceArtifactId)).size === value.length &&
    value.every((item) => item && typeof item === 'object' &&
      Object.keys(item).sort().join(',') === 'compilationHash,compilationId,pipelineHash,sourceArtifactId,sourceManifestId' &&
      ID_PATTERN.test(item.sourceArtifactId) && ID_PATTERN.test(item.sourceManifestId) &&
      ID_PATTERN.test(item.compilationId) && SHA256_PATTERN.test(item.compilationHash) &&
      SHA256_PATTERN.test(item.pipelineHash))
}

function parseColorPipelineBindings(value: string): readonly Readonly<RenderColorPipelineBinding>[] {
  try {
    const parsed = JSON.parse(value) as unknown
    if (!validColorPipelineBindings(parsed) || stableSerialize(parsed) !== value) throw new Error('invalid')
    return Object.freeze((parsed as RenderColorPipelineBinding[]).map((item) => Object.freeze(item)))
  } catch {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored render color pipeline bindings are invalid')
  }
}

function parseStoredCommandImpact(value: string) {
  try {
    const payload = JSON.parse(value) as unknown
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload) || !('impact' in payload)) {
      throw new Error('invalid')
    }
    return parseCommandImpact((payload as { impact: unknown }).impact)
  } catch (error) {
    if (error instanceof DomainError && error.code === 'PERSISTENCE_CONFLICT') throw error
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored proxy reuse Command impact is invalid')
  }
}

function parseStoredRecord(value: string, field: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('invalid')
    }
    return parsed as Record<string, unknown>
  } catch {
    throw new DomainError('PERSISTENCE_CONFLICT', `Stored ${field} is invalid`)
  }
}


/**
 * The YuNet diagnostic has no window; the V9 timeline profile has a bounded window of TIMELINE frames; the V9 source profile (W65b)
 * a bounded window of SOURCE frames and none on the timeline (mirrors the table CHECK).
 */
function validFaceProfileWindow(
  profile: string, start: number | null, end: number | null, sourceStart: number | null = null, sourceEnd: number | null = null,
): boolean {
  const bounded = (from: number | null, to: number | null) => from !== null && to !== null && Number.isSafeInteger(from) &&
    Number.isSafeInteger(to) && from >= 0 && to > from && to - from <= 300
  if (profile === 'yunet-v5-diagnostic') return start === null && end === null && sourceStart === null && sourceEnd === null
  if (profile === 'openvino-face0204-v9') return bounded(start, end) && sourceStart === null && sourceEnd === null
  return profile === 'openvino-face0204-v9-source' && start === null && end === null && bounded(sourceStart, sourceEnd)
}

function hydrateSyntheticRenderContext(
  detail: NonNullable<StoredOperation['syntheticProductionRender']>,
): Readonly<SyntheticProductionRenderContext> {
  try {
    const parsed = JSON.parse(detail.contextJson) as SyntheticProductionRenderContext
    assertSyntheticProductionRenderContext(parsed)
    if (
      stableSerialize(parsed) !== detail.contextJson ||
      parsed.operationId !== detail.operationId ||
      parsed.workspaceId !== detail.workspaceId ||
      parsed.projectId !== detail.projectId ||
      parsed.projectVersionId !== detail.projectVersionId ||
      parsed.projectVersionHash !== detail.projectVersionHash ||
      parsed.productionRunId !== detail.productionRunId ||
      parsed.editPlanSnapshotId !== detail.editPlanSnapshotId ||
      parsed.editPlanSnapshotHash !== detail.editPlanSnapshotHash ||
      parsed.planHash !== detail.planHash ||
      parsed.outputKind !== detail.outputKind ||
      parsed.aspectRatio !== detail.aspectRatio ||
      parsed.renderInputRef !== detail.renderInputRef ||
      parsed.renderInputHash !== detail.renderInputHash ||
      parsed.propsHash !== detail.propsHash ||
      parsed.outputArtifactId !== detail.outputArtifactId ||
      parsed.outputManifestId !== detail.outputManifestId ||
      parsed.contextHash !== detail.contextHash
    ) throw new Error('binding mismatch')
    return parsed
  } catch {
    throw new DomainError(
      'PERSISTENCE_CONFLICT',
      'Stored synthetic production render context is invalid',
      { operationId: detail.operationId },
    )
  }
}
const OUTPUT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,510}\.mp4$/

function checkpointFields(detail: StoredOperation['artifactRender']) {
  if (!detail) return []
  return [
    detail.outputKey,
    detail.outputSha256,
    detail.outputByteSize,
    detail.outputWidth,
    detail.outputHeight,
    detail.outputFps,
    detail.outputDurationInFrames,
    detail.outputCodec,
    detail.outputContainer,
    detail.outputAttempt,
    detail.outputCommittedAt,
    detail.outputRecordedAt,
  ]
}

function hasCompleteCheckpoint(detail: NonNullable<StoredOperation['artifactRender']>): boolean {
  return checkpointFields(detail).every((value) => value !== null)
}

function parseCommandDate(value: string, field: string): Date {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new DomainError('INVALID_PUBLIC_OPERATION', `${field} must be a valid date`)
  }
  return date
}

function isUniqueConstraintError(error: unknown): error is { code: 'P2002' } {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002'
}

function isSerializationConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  if (error.code === 'P2034') return true
  return error.code === 'P2010' && 'meta' in error && typeof error.meta === 'object' &&
    error.meta !== null && 'code' in error.meta && error.meta.code === '40001'
}

function parseResult(value: string | null): PublicOperationResult | undefined {
  if (value === null) return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      Object.keys(parsed).some((key) => key !== 'resource') ||
      !('resource' in parsed) ||
      typeof parsed.resource !== 'object' ||
      parsed.resource === null ||
      Array.isArray(parsed.resource)
    ) {
      throw new Error('invalid result')
    }
    const resource = parsed.resource as Record<string, unknown>
    if (typeof resource.id !== 'string') {
      throw new Error('invalid result resource')
    }
    if (resource.type === 'media-artifact') {
      if (
        Object.keys(resource).some((key) => !['type', 'id', 'manifestId'].includes(key)) ||
        typeof resource.manifestId !== 'string'
      ) throw new Error('invalid media result resource')
      return { resource: {
        type: 'media-artifact',
        id: resource.id,
        manifestId: resource.manifestId,
      } }
    }
    if (
      resource.type !== 'project-version' ||
      Object.keys(resource).some((key) => !['type', 'id'].includes(key))
    ) throw new Error('invalid project version result resource')
    return { resource: { type: 'project-version', id: resource.id } }
  } catch {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored PublicOperation result is invalid')
  }
}

function hydrateLongFormCostSource(
  detail: NonNullable<StoredOperation['longFormIndexWorkflow']>,
): Readonly<LongFormIndexWorkflow> {
  try {
    const workflow = hydrateLongFormIndexWorkflow(
      JSON.parse(detail.workflowJson) as unknown,
    )
    if (
      stableSerialize(workflow) !== detail.workflowJson ||
      workflow.id !== detail.id ||
      workflow.workspaceId !== detail.workspaceId ||
      workflow.projectId !== detail.projectId ||
      workflow.runHash !== detail.runHash ||
      workflow.budget.currency !== detail.budgetCurrency ||
      workflow.budget.maximumCostMinorUnits !==
        detail.maximumCostMinorUnits ||
      workflow.summary.costMinorUnits !== detail.costMinorUnits
    ) {
      throw new Error('long-form cost source mismatch')
    }
    return workflow
  } catch {
    throw new DomainError(
      'PERSISTENCE_CONFLICT',
      'Stored long-form operation cost source is invalid',
      { operationId: detail.operationId },
    )
  }
}

function hydrateOperationAuthenticationAudit(row: StoredOperation): Readonly<ApiAccessAuditContext> {
  try {
    if (
      !row.actorCredentialId || !row.actorEnvironment ||
      !row.actorAuthenticationKind || !row.actorContextHash
    ) throw new Error('missing audit')
    const audit = createApiAccessAuditContext({
      clientId: row.clientId,
      credentialId: row.actorCredentialId,
      workspaceId: row.workspaceId,
      environment: row.actorEnvironment as 'sandbox' | 'production',
      authenticationKind: row.actorAuthenticationKind as 'bearer' | 'ui-session',
      ...(row.delegatedUserId ? { delegatedUserId: row.delegatedUserId } : {}),
      ...(row.delegatedIdentityId ? { delegatedIdentityId: row.delegatedIdentityId } : {}),
      ...(row.workspaceRole ? { workspaceRole: row.workspaceRole as WorkspaceMemberRole } : {}),
    })
    if (audit.contextHash !== row.actorContextHash) throw new Error('context hash mismatch')
    return audit
  } catch {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored PublicOperation actor audit is invalid')
  }
}

function assertAuthenticationAudit(
  audit: Readonly<ApiAccessAuditContext>,
  workspaceId: string,
): Readonly<ApiAccessAuditContext> {
  try {
    const canonical = createApiAccessAuditContext({
      clientId: audit.clientId,
      credentialId: audit.credentialId,
      workspaceId: audit.workspaceId,
      environment: audit.environment,
      authenticationKind: audit.authenticationKind,
      ...(audit.delegatedUserId ? { delegatedUserId: audit.delegatedUserId } : {}),
      ...(audit.delegatedIdentityId ? { delegatedIdentityId: audit.delegatedIdentityId } : {}),
      ...(audit.workspaceRole ? { workspaceRole: audit.workspaceRole } : {}),
    })
    if (canonical.contextHash !== audit.contextHash || canonical.workspaceId !== workspaceId) {
      throw new Error('audit mismatch')
    }
    return canonical
  } catch {
    throw new DomainError('AUTH_INVALID', 'PublicOperation authentication audit is invalid')
  }
}

function operationControlAuditData(audit: Readonly<ApiAccessAuditContext>) {
  return {
    actorClientId: audit.clientId,
    actorCredentialId: audit.credentialId,
    actorEnvironment: audit.environment,
    actorAuthenticationKind: audit.authenticationKind,
    actorContextHash: audit.contextHash,
    delegatedUserId: audit.delegatedUserId,
    delegatedIdentityId: audit.delegatedIdentityId,
    workspaceRole: audit.workspaceRole,
  }
}

export function hydratePublicOperationRecord(row: StoredOperation): PublicOperationRecord {
  const authenticationAudit = hydrateOperationAuthenticationAudit(row)
  const renderDetail = row.artifactRender
  const ingestDetail = row.mediaIngest
  const projectRenderDetail = row.projectProxyRender
  const finalExportDetail = row.projectFinalExport
  const sourceCleanupDetail = row.sourceCleanupPlan
  const longFormDetail = row.longFormIndexWorkflow
  const longFormWorkflow = longFormDetail
    ? hydrateLongFormCostSource(longFormDetail)
    : undefined
  const directorDetail = row.projectDirectorRun
  const perceptionDetail = row.perceptionProducerOperation
  const temporalDetail = row.temporalProducerOperation
  const faceDetail = row.faceProducerOperation
  const syntheticRenderDetail = row.syntheticProductionRender
  const syntheticRenderContext = syntheticRenderDetail
    ? hydrateSyntheticRenderContext(syntheticRenderDetail)
    : undefined
  const isRender = row.type === 'artifact-render'
  const isIngest = row.type === 'media-ingest'
  const isProjectRender = row.type === 'project-proxy-render'
  const isFinalExport = row.type === 'project-final-export'
  const isSourceCleanup = row.type === 'source-cleanup'
  const isLongFormIndex = row.type === 'long-form-index'
  const isDirector = row.type === 'project-director-run'
  const isPerception = row.type === 'perception-producer-run'
  const isTemporal = row.type === 'perception-temporal-run'
  const isFace = row.type === 'perception-face-run'
  const isSyntheticRender = row.type === 'synthetic-production-render'
  const projectColorBindings = projectRenderDetail
    ? parseColorPipelineBindings(projectRenderDetail.colorPipelineBindingsJson)
    : undefined
  const projectReuseFields = projectRenderDetail ? [
    projectRenderDetail.reusedFromOperationId,
    projectRenderDetail.reuseCommandId,
    projectRenderDetail.reuseImpactHash,
    projectRenderDetail.reuseBaseVersionId,
  ] : []
  const isProjectReuse = projectReuseFields.length > 0 && projectReuseFields.every((value) => value !== null)
  const hasPartialProjectReuse = projectReuseFields.some((value) => value !== null) && !isProjectReuse
  const finalColorBindings = finalExportDetail
    ? parseColorPipelineBindings(finalExportDetail.colorPipelineBindingsJson)
    : undefined
  if (
    (((isDirector || isSyntheticRender || isPerception || isTemporal || isFace) && row.targetType !== 'project-version') ||
      (!isDirector && !isSyntheticRender && !isPerception && !isTemporal && !isFace && row.targetType !== 'media-artifact')) ||
    [
      isRender,
      isIngest,
      isProjectRender,
      isFinalExport,
      isSourceCleanup,
      isLongFormIndex,
      isDirector,
      isPerception,
      isTemporal,
      isFace,
      isSyntheticRender,
    ].filter(Boolean).length !== 1
    || [renderDetail, ingestDetail, projectRenderDetail, finalExportDetail,
      sourceCleanupDetail, longFormDetail, directorDetail, perceptionDetail, temporalDetail, faceDetail, syntheticRenderDetail]
      .filter(Boolean).length !== 1
  ) {
    throw new DomainError(
      'PERSISTENCE_CONFLICT',
      'Stored PublicOperation context is invalid',
      { operationId: row.id },
    )
  }
  if (isRender && (
    !renderDetail || ingestDetail || projectRenderDetail || finalExportDetail || sourceCleanupDetail || longFormDetail || directorDetail || row.targetId !== renderDetail.artifactId ||
    row.projectId !== null ||
    row.workspaceId !== renderDetail.workspaceId ||
    renderDetail.manifest.artifactId !== renderDetail.artifactId ||
    renderDetail.authorization.artifactId !== renderDetail.artifactId ||
    renderDetail.authorization.manifestId !== renderDetail.manifestId ||
    renderDetail.authorization.inputHash !== renderDetail.inputHash ||
    renderDetail.authorization.clientId !== row.clientId ||
    renderDetail.authorization.actorContextHash !== row.actorContextHash ||
    renderDetail.authorization.status !== 'authorized' ||
    !SHA256_PATTERN.test(renderDetail.inputHash)
  )) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored render operation context is invalid', { operationId: row.id })
  }
  if (isSyntheticRender && (
    !syntheticRenderDetail || !syntheticRenderContext ||
    row.targetId !== syntheticRenderContext.projectVersionId ||
    row.projectId !== syntheticRenderContext.projectId ||
    row.workspaceId !== syntheticRenderContext.workspaceId
  )) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored synthetic render operation binding is invalid', { operationId: row.id })
  }
  if (isIngest && (
    !ingestDetail || renderDetail || projectRenderDetail || finalExportDetail || sourceCleanupDetail || longFormDetail || directorDetail || row.targetId !== ingestDetail.sourceArtifactId ||
    row.projectId !== ingestDetail.projectId ||
    row.workspaceId !== ingestDetail.workspaceId ||
    !ID_PATTERN.test(ingestDetail.projectId) || !ID_PATTERN.test(ingestDetail.sourceManifestId) ||
    ingestDetail.originalFileName.trim().length < 1
  )) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored ingest operation context is invalid', { operationId: row.id })
  }
  if (isProjectRender && (
    !projectRenderDetail || renderDetail || ingestDetail || finalExportDetail || sourceCleanupDetail || longFormDetail || directorDetail ||
    row.targetId !== projectRenderDetail.outputArtifactId ||
    row.projectId !== projectRenderDetail.projectId ||
    row.workspaceId !== projectRenderDetail.workspaceId ||
    ![projectRenderDetail.projectId, projectRenderDetail.projectVersionId, projectRenderDetail.editPlanSnapshotId,
      projectRenderDetail.sourceArtifactId, projectRenderDetail.sourceManifestId, projectRenderDetail.outputArtifactId,
      projectRenderDetail.outputManifestId].every((value) => ID_PATTERN.test(value)) ||
    !SHA256_PATTERN.test(projectRenderDetail.inputHash) || hasPartialProjectReuse ||
    (projectRenderDetail.outputVariantId !== null && !ID_PATTERN.test(projectRenderDetail.outputVariantId)) ||
    (isProjectReuse && (
      row.status !== 'succeeded' || row.phase !== 'completed' ||
      !ID_PATTERN.test(projectRenderDetail.reusedFromOperationId as string) ||
      !ID_PATTERN.test(projectRenderDetail.reuseCommandId as string) ||
      !ID_PATTERN.test(projectRenderDetail.reuseBaseVersionId as string) ||
      !SHA256_PATTERN.test(projectRenderDetail.reuseImpactHash as string)
    )) ||
    projectRenderDetail.originalFileName.trim().length < 1
  )) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored project proxy render context is invalid', { operationId: row.id })
  }
  if (isFinalExport && (
    !finalExportDetail || renderDetail || ingestDetail || projectRenderDetail || sourceCleanupDetail || longFormDetail || directorDetail ||
    row.targetId !== finalExportDetail.outputArtifactId ||
    row.projectId !== finalExportDetail.projectId ||
    row.workspaceId !== finalExportDetail.workspaceId ||
    ![finalExportDetail.projectId, finalExportDetail.projectVersionId, finalExportDetail.editPlanSnapshotId,
      finalExportDetail.directorRunId, finalExportDetail.qualitySnapshotId,
      finalExportDetail.proxyReviewId, finalExportDetail.proxyArtifactId, finalExportDetail.sourceArtifactId,
      finalExportDetail.sourceManifestId, finalExportDetail.outputArtifactId,
      finalExportDetail.outputManifestId, finalExportDetail.approvedById].every((value) => ID_PATTERN.test(value)) ||
    ![finalExportDetail.projectVersionHash, finalExportDetail.qualitySnapshotHash,
      finalExportDetail.proxyReviewHash, finalExportDetail.inputHash].every((value) => SHA256_PATTERN.test(value)) ||
    !['9:16', '16:9', '4:5', '1:1', '21:9'].includes(finalExportDetail.outputAspectRatio) ||
    (finalExportDetail.outputVariantId !== null && !ID_PATTERN.test(finalExportDetail.outputVariantId)) ||
    ![finalExportDetail.outputWidth, finalExportDetail.outputHeight, finalExportDetail.outputFps].every((value) => Number.isSafeInteger(value) && value > 0) ||
    finalExportDetail.outputWidth % 2 !== 0 || finalExportDetail.outputHeight % 2 !== 0 ||
    finalExportDetail.outputCodec !== 'h264' ||
    finalExportDetail.outputAudioCodec !== 'aac' ||
    finalExportDetail.outputContainer !== 'mp4' ||
    finalExportDetail.outputQuality !== 'final' ||
    !['api-client', 'user'].includes(finalExportDetail.approvedByType) ||
    finalExportDetail.originalFileName.trim().length < 1
  )) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored project final export context is invalid', { operationId: row.id })
  }
  if (isSourceCleanup && (
    !sourceCleanupDetail || renderDetail || ingestDetail ||
    projectRenderDetail || finalExportDetail || longFormDetail || directorDetail ||
    row.targetId !== sourceCleanupDetail.outputArtifactId ||
    row.projectId !== sourceCleanupDetail.projectId ||
    row.workspaceId !== sourceCleanupDetail.workspaceId ||
    row.clientId !== sourceCleanupDetail.createdByClientId ||
    sourceCleanupDetail.operationId !== row.id ||
    sourceCleanupDetail.decision !== 'execute' ||
    sourceCleanupDetail.postCleanupReviewRequired !== true ||
    ![
      sourceCleanupDetail.projectId,
      sourceCleanupDetail.id,
      sourceCleanupDetail.sourceArtifactId,
      sourceCleanupDetail.sourceManifestId,
      sourceCleanupDetail.outputArtifactId,
      sourceCleanupDetail.outputManifestId,
    ].every((value) =>
      typeof value === 'string' && ID_PATTERN.test(value)) ||
    ![
      sourceCleanupDetail.planHash,
      sourceCleanupDetail.sourceArtifactSha256,
    ].every((value) => SHA256_PATTERN.test(value)) ||
    !['trim', 'crop-reframe', 'cover', 'separation'].includes(
      sourceCleanupDetail.selectedStrategy,
    )
  )) {
    throw new DomainError(
      'PERSISTENCE_CONFLICT',
      'Stored source cleanup operation context is invalid',
      { operationId: row.id },
    )
  }
  if (isLongFormIndex && (
    !longFormDetail || renderDetail || ingestDetail ||
    projectRenderDetail || finalExportDetail ||
    sourceCleanupDetail || directorDetail ||
    row.targetId !== longFormDetail.sourceArtifactId ||
    row.projectId !== longFormDetail.projectId ||
    row.workspaceId !== longFormDetail.workspaceId ||
    row.clientId !== longFormDetail.createdByClientId ||
    longFormDetail.operationId !== row.id ||
    ![
      longFormDetail.id,
      longFormDetail.projectId,
      longFormDetail.sourceArtifactId,
      longFormDetail.sourceManifestId,
    ].every((value) => ID_PATTERN.test(value)) ||
    ![
      longFormDetail.sourceArtifactSha256,
      longFormDetail.sourceManifestHash,
      longFormDetail.runHash,
    ].every((value) => SHA256_PATTERN.test(value)) ||
    (
      (longFormDetail.sourceTranscriptId === null) !==
      (longFormDetail.sourceTranscriptHash === null)
    ) ||
    (
      longFormDetail.sourceTranscriptId !== null &&
      (
        !ID_PATTERN.test(longFormDetail.sourceTranscriptId) ||
        !SHA256_PATTERN.test(
          longFormDetail.sourceTranscriptHash as string,
        )
      )
    )
  )) {
    throw new DomainError(
      'PERSISTENCE_CONFLICT',
      'Stored long-form index operation context is invalid',
      { operationId: row.id },
    )
  }
  if (isDirector && (
    !directorDetail || renderDetail || ingestDetail || projectRenderDetail ||
    finalExportDetail || sourceCleanupDetail || longFormDetail ||
    row.projectId !== directorDetail.projectId ||
    row.workspaceId !== directorDetail.workspaceId ||
    row.targetId !== directorDetail.resultVersionId ||
    ![directorDetail.projectId, directorDetail.baseVersionId,
      directorDetail.resultVersionId].every((value) => ID_PATTERN.test(value)) ||
    !SHA256_PATTERN.test(directorDetail.baseHash) ||
    !validDirectorObjectiveBinding(directorDetail) ||
    (directorDetail.supersedesRunId !== null &&
      !ID_PATTERN.test(directorDetail.supersedesRunId)) ||
    (directorDetail.desiredActionJson !== null &&
      (directorDetail.desiredActionJson.length < 2 ||
        directorDetail.desiredActionJson.length > 8192)) ||
    (directorDetail.reason !== null &&
      (directorDetail.reason.trim().length < 1 || directorDetail.reason.length > 1000)) ||
    (directorDetail.delegatedUserId !== null &&
      !ID_PATTERN.test(directorDetail.delegatedUserId)) ||
    ((row.status === 'succeeded') !== Boolean(directorDetail.directorRun)) ||
    (directorDetail.directorRun && (
      directorDetail.directorRun.operationId !== row.id ||
      directorDetail.directorRun.workspaceId !== row.workspaceId ||
      directorDetail.directorRun.projectId !== directorDetail.projectId ||
      directorDetail.directorRun.baseVersionId !== directorDetail.baseVersionId ||
      directorDetail.directorRun.resultVersionId !== directorDetail.resultVersionId ||
      directorDetail.directorRun.objective !== directorDetail.objective ||
      directorDetail.directorRun.objectiveVersion !== directorDetail.objectiveVersion ||
      directorDetail.directorRun.rubricRef !== directorDetail.rubricRef ||
      directorDetail.directorRun.supersedesRunId !== directorDetail.supersedesRunId
    ))
  )) {
    throw new DomainError(
      'PERSISTENCE_CONFLICT',
      'Stored project Director operation context is invalid',
      { operationId: row.id },
    )
  }
  if (isPerception && (
    !perceptionDetail || row.projectId !== perceptionDetail.projectId ||
    row.workspaceId !== perceptionDetail.workspaceId ||
    row.targetId !== perceptionDetail.projectVersionId ||
    perceptionDetail.operationId !== row.id ||
    ![perceptionDetail.projectId, perceptionDetail.projectVersionId,
      perceptionDetail.sourceArtifactId, perceptionDetail.editPlanSnapshotId]
      .every((value) => ID_PATTERN.test(value)) ||
    ![perceptionDetail.projectVersionHash, perceptionDetail.sourceSha256,
      perceptionDetail.editPlanSnapshotHash, perceptionDetail.requestHash]
      .every((value) => SHA256_PATTERN.test(value)) ||
    !Number.isSafeInteger(perceptionDetail.sampleIntervalFrames) ||
    perceptionDetail.sampleIntervalFrames < 1 || perceptionDetail.sampleIntervalFrames > 300
  )) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored perception producer operation context is invalid', { operationId: row.id })
  }
  if (isTemporal && (
    !temporalDetail || row.projectId !== temporalDetail.projectId ||
    row.workspaceId !== temporalDetail.workspaceId || row.targetId !== temporalDetail.projectVersionId ||
    temporalDetail.operationId !== row.id ||
    ![temporalDetail.projectId, temporalDetail.projectVersionId,
      temporalDetail.sourceArtifactId, temporalDetail.editPlanSnapshotId]
      .every((value) => ID_PATTERN.test(value)) ||
    ![temporalDetail.projectVersionHash, temporalDetail.sourceSha256,
      temporalDetail.editPlanSnapshotHash, temporalDetail.requestHash]
      .every((value) => SHA256_PATTERN.test(value))
  )) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored temporal producer operation context is invalid', { operationId: row.id })
  }
  if (isFace && (
    !faceDetail || row.projectId !== faceDetail.projectId ||
    row.workspaceId !== faceDetail.workspaceId || row.targetId !== faceDetail.projectVersionId ||
    faceDetail.operationId !== row.id ||
    ![faceDetail.projectId, faceDetail.projectVersionId,
      faceDetail.sourceArtifactId, faceDetail.editPlanSnapshotId]
      .every((value) => ID_PATTERN.test(value)) ||
    ![faceDetail.projectVersionHash, faceDetail.sourceSha256,
      faceDetail.editPlanSnapshotHash, faceDetail.requestHash]
      .every((value) => SHA256_PATTERN.test(value)) ||
    !Number.isSafeInteger(faceDetail.sampleIntervalFrames) ||
    faceDetail.sampleIntervalFrames < 1 || faceDetail.sampleIntervalFrames > 300 ||
    !validFaceProfileWindow(faceDetail.detectorProfile, faceDetail.windowStartTimelineFrame, faceDetail.windowEndTimelineFrame,
      faceDetail.windowStartSourceFrame, faceDetail.windowEndSourceFrame)
  )) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored face producer operation context is invalid', { operationId: row.id })
  }
  const outputFields = checkpointFields(renderDetail)
  const hasAnyCheckpoint = outputFields.some((value) => value !== null)
  if (
    hasAnyCheckpoint &&
    (!renderDetail || !hasCompleteCheckpoint(renderDetail) ||
      !OUTPUT_KEY_PATTERN.test(renderDetail.outputKey as string) ||
      (renderDetail.outputKey as string).length > 512 ||
      (renderDetail.outputKey as string).includes('//') ||
      !SHA256_PATTERN.test(renderDetail.outputSha256 as string) ||
      (renderDetail.outputByteSize as bigint) <= BigInt(0) ||
      (renderDetail.outputWidth as number) <= 0 ||
      (renderDetail.outputHeight as number) <= 0 ||
      (renderDetail.outputFps as number) <= 0 ||
      (renderDetail.outputDurationInFrames as number) <= 0 ||
      renderDetail.outputCodec !== 'h264' ||
      renderDetail.outputContainer !== 'mp4' ||
      (renderDetail.outputAttempt as number) <= 0 ||
      (renderDetail.outputRecordedAt as Date).getTime() <
        (renderDetail.outputCommittedAt as Date).getTime() ||
      renderDetail.outputSha256 !== renderDetail.artifact.sha256 ||
      renderDetail.outputByteSize !== renderDetail.artifact.byteSize ||
      renderDetail.outputContainer !== renderDetail.artifact.container)
  ) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored render checkpoint is invalid')
  }
  const hasCompleteLease =
    row.leaseOwner !== null && row.leaseExpiresAt !== null && row.heartbeatAt !== null
  if (
    (row.status === 'running' &&
      (!hasCompleteLease ||
        !ID_PATTERN.test(row.leaseOwner as string) ||
        (row.leaseExpiresAt as Date).getTime() <= (row.heartbeatAt as Date).getTime())) ||
    (row.status !== 'running' &&
      (row.leaseOwner !== null || row.leaseExpiresAt !== null || row.heartbeatAt !== null))
  ) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored PublicOperation lease is invalid')
  }
  const progressFields = [row.progressCompleted, row.progressTotal, row.progressUnit]
  const hasProgress = progressFields.some((value) => value !== null)
  if (hasProgress && row.progressCompleted === null) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored PublicOperation progress is invalid')
  }
  const hasAnyError =
    row.errorCode !== null || row.errorMessage !== null || row.errorRetryable !== null
  if (
    hasAnyError &&
    (row.errorCode === null || row.errorMessage === null || row.errorRetryable === null)
  ) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored PublicOperation error is invalid')
  }
  if (
    (row.status === 'retrying' &&
      (row.nextAttemptAt === null ||
        row.nextAttemptAt.getTime() <= row.updatedAt.getTime() ||
        row.deadLetteredAt !== null)) ||
    (row.status === 'failed' &&
      (row.nextAttemptAt !== null ||
        (row.deadLetteredAt !== null &&
          (row.completedAt === null ||
            row.deadLetteredAt.getTime() !== row.completedAt.getTime())))) ||
    (!['retrying', 'failed'].includes(row.status) &&
      (row.nextAttemptAt !== null || row.deadLetteredAt !== null))
  ) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Stored PublicOperation retry schedule is invalid')
  }

  try {
    const operation = rehydratePublicOperation({
      schemaVersion: 'public-operation/v1',
      id: row.id,
      workspaceId: row.workspaceId,
      ...(row.projectId ? { projectId: row.projectId } : {}),
      clientId: row.clientId,
      type: row.type as PublicOperation['type'],
      status: row.status as PublicOperation['status'],
      phase: row.phase as PublicOperation['phase'],
      ...(hasProgress
        ? {
            progress: {
              completed: row.progressCompleted as number,
              ...(row.progressTotal !== null ? { total: row.progressTotal } : {}),
              ...(row.progressUnit !== null ? { unit: row.progressUnit } : {}),
            },
          }
        : {}),
      cancelable: row.cancelable,
      retryable: row.retryable,
      target: isDirector || isSyntheticRender || isPerception || isTemporal || isFace ? {
        type: 'project-version',
        id: isDirector
          ? directorDetail!.resultVersionId
          : isPerception ? perceptionDetail!.projectVersionId
            : isTemporal ? temporalDetail!.projectVersionId
              : isFace ? faceDetail!.projectVersionId : syntheticRenderContext!.projectVersionId,
      } : {
        type: 'media-artifact',
        id: isRender
          ? renderDetail!.artifactId
          : isIngest
            ? ingestDetail!.sourceArtifactId
            : isProjectRender
              ? projectRenderDetail!.outputArtifactId
              : isFinalExport
                ? finalExportDetail!.outputArtifactId
                : isSourceCleanup
                  ? sourceCleanupDetail!.outputArtifactId!
                  : longFormDetail!.sourceArtifactId,
        manifestId: isRender
          ? renderDetail!.manifestId
          : isIngest
            ? ingestDetail!.sourceManifestId
            : isProjectRender
              ? projectRenderDetail!.outputManifestId
              : isFinalExport
                ? finalExportDetail!.outputManifestId
                : isSourceCleanup
                  ? sourceCleanupDetail!.outputManifestId!
                  : longFormDetail!.sourceManifestId,
      },
      ...(row.resultJson !== null ? { result: parseResult(row.resultJson) } : {}),
      ...(hasAnyError
        ? {
            error: {
              code: row.errorCode as string,
              message: row.errorMessage as string,
              retryable: row.errorRetryable as boolean,
            },
          }
        : {}),
      ...(longFormWorkflow
        ? {
            estimatedCost: {
              currency: longFormWorkflow.budget.currency,
              estimatedMinorUnits: longFormWorkflow.stages.reduce(
                (total, stage) =>
                  total + stage.budget.estimatedCostMinorUnits,
                0,
              ),
              maximumMinorUnits:
                longFormWorkflow.budget.maximumCostMinorUnits,
            },
            ...(['succeeded', 'failed', 'canceled'].includes(row.status)
              ? {
                  actualCost: {
                    currency: longFormWorkflow.budget.currency,
                    minorUnits: longFormWorkflow.summary.costMinorUnits,
                  },
                }
              : {}),
          }
        : {}),
      attempt: row.attempt,
      maxAttempts: row.maxAttempts,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      ...(row.startedAt ? { startedAt: row.startedAt.toISOString() } : {}),
      ...(row.completedAt ? { completedAt: row.completedAt.toISOString() } : {}),
      ...(row.nextAttemptAt ? { nextAttemptAt: row.nextAttemptAt.toISOString() } : {}),
      ...(row.deadLetteredAt ? { deadLetteredAt: row.deadLetteredAt.toISOString() } : {}),
    })
    return Object.freeze({
      operation,
      authenticationAudit,
      ...(row.traceId ? { traceId: row.traceId } : {}),
      context: Object.freeze(isRender ? {
        kind: 'artifact-render' as const,
        authorizationId: renderDetail!.authorizationId,
        inputHash: renderDetail!.inputHash,
      } : isSyntheticRender ? {
        kind: 'synthetic-production-render' as const,
        projectId: syntheticRenderContext!.projectId,
        projectVersionId: syntheticRenderContext!.projectVersionId,
        projectVersionHash: syntheticRenderContext!.projectVersionHash,
        productionRunId: syntheticRenderContext!.productionRunId,
        editPlanSnapshotId: syntheticRenderContext!.editPlanSnapshotId,
        editPlanSnapshotHash: syntheticRenderContext!.editPlanSnapshotHash,
        planHash: syntheticRenderContext!.planHash,
        outputKind: syntheticRenderContext!.outputKind,
        aspectRatio: syntheticRenderContext!.aspectRatio,
        renderInputRef: syntheticRenderContext!.renderInputRef,
        renderInputHash: syntheticRenderContext!.renderInputHash,
        propsHash: syntheticRenderContext!.propsHash,
        outputArtifactId: syntheticRenderContext!.outputArtifactId,
        outputManifestId: syntheticRenderContext!.outputManifestId,
        contextHash: syntheticRenderContext!.contextHash,
      } : isIngest ? {
        kind: 'media-ingest' as const,
        uploadId: ingestDetail!.uploadId,
        projectId: ingestDetail!.projectId,
        originalFileName: ingestDetail!.originalFileName,
        sourceArtifactId: ingestDetail!.sourceArtifactId,
        sourceManifestId: ingestDetail!.sourceManifestId,
      } : isProjectRender && isProjectReuse ? {
        kind: 'project-proxy-reuse' as const,
        projectId: projectRenderDetail!.projectId,
        projectVersionId: projectRenderDetail!.projectVersionId,
        editPlanSnapshotId: projectRenderDetail!.editPlanSnapshotId,
        commandId: projectRenderDetail!.reuseCommandId!,
        impactHash: projectRenderDetail!.reuseImpactHash!,
        baseVersionId: projectRenderDetail!.reuseBaseVersionId!,
        reusedFromOperationId: projectRenderDetail!.reusedFromOperationId!,
        sourceArtifactId: projectRenderDetail!.sourceArtifactId,
        sourceManifestId: projectRenderDetail!.sourceManifestId,
        inputHash: projectRenderDetail!.inputHash,
        outputArtifactId: projectRenderDetail!.outputArtifactId,
        outputManifestId: projectRenderDetail!.outputManifestId,
        originalFileName: projectRenderDetail!.originalFileName,
        ...(projectRenderDetail!.outputVariantId ? { outputVariantId: projectRenderDetail!.outputVariantId } : {}),
      } : isProjectRender ? {
        kind: 'project-proxy-render' as const,
        projectId: projectRenderDetail!.projectId,
        projectVersionId: projectRenderDetail!.projectVersionId,
        editPlanSnapshotId: projectRenderDetail!.editPlanSnapshotId,
        sourceArtifactId: projectRenderDetail!.sourceArtifactId,
        sourceManifestId: projectRenderDetail!.sourceManifestId,
        colorPipelineBindings: projectColorBindings!,
        inputHash: projectRenderDetail!.inputHash,
        outputArtifactId: projectRenderDetail!.outputArtifactId,
        outputManifestId: projectRenderDetail!.outputManifestId,
        originalFileName: projectRenderDetail!.originalFileName,
        ...(projectRenderDetail!.outputVariantId ? { outputVariantId: projectRenderDetail!.outputVariantId } : {}),
        // W70 readiness (R2): the worker recomputes it and refuses to render when it moved since enqueue.
        ...(projectRenderDetail!.renderContentHash ? { renderContentHash: projectRenderDetail!.renderContentHash } : {}),
        ...(projectRenderDetail!.renderablePlanHash ? { renderableSnapshot: {
          planId: projectRenderDetail!.renderablePlanId!,
          planHash: projectRenderDetail!.renderablePlanHash,
          origin: projectRenderDetail!.renderableOrigin as 'localization' | 'music-led-montage',
          sourceId: projectRenderDetail!.renderableSourceId!,
          sourceHash: projectRenderDetail!.renderableSourceHash!,
          variantId: projectRenderDetail!.renderableVariantId!,
          format: projectRenderDetail!.renderableFormat!,
        } } : {}),
      } : isFinalExport ? {
        kind: 'project-final-export' as const,
        projectId: finalExportDetail!.projectId,
        projectVersionId: finalExportDetail!.projectVersionId,
        projectVersionHash: finalExportDetail!.projectVersionHash,
        editPlanSnapshotId: finalExportDetail!.editPlanSnapshotId,
        directorRunId: finalExportDetail!.directorRunId,
        ...(finalExportDetail!.directorInheritanceJson
          ? { directorInheritance: parseDirectorRunInheritance(parseStoredRecord(finalExportDetail!.directorInheritanceJson, 'final export Director inheritance')) }
          : {}),
        qualitySnapshotId: finalExportDetail!.qualitySnapshotId,
        qualitySnapshotHash: finalExportDetail!.qualitySnapshotHash,
        proxyReviewId: finalExportDetail!.proxyReviewId,
        proxyReviewHash: finalExportDetail!.proxyReviewHash,
        proxyArtifactId: finalExportDetail!.proxyArtifactId,
        sourceArtifactId: finalExportDetail!.sourceArtifactId,
        sourceManifestId: finalExportDetail!.sourceManifestId,
        colorPipelineBindings: finalColorBindings!,
        inputHash: finalExportDetail!.inputHash,
        outputArtifactId: finalExportDetail!.outputArtifactId,
        outputManifestId: finalExportDetail!.outputManifestId,
        outputSpec: {
          aspectRatio: finalExportDetail!.outputAspectRatio as '9:16' | '16:9' | '4:5' | '1:1' | '21:9',
          width: finalExportDetail!.outputWidth,
          height: finalExportDetail!.outputHeight,
          fps: finalExportDetail!.outputFps,
          codec: finalExportDetail!.outputCodec as 'h264',
          audioCodec: finalExportDetail!.outputAudioCodec as 'aac',
          container: finalExportDetail!.outputContainer as 'mp4',
          quality: finalExportDetail!.outputQuality as 'final',
        },
        approval: {
          actorType: finalExportDetail!.approvedByType as 'api-client' | 'user',
          actorId: finalExportDetail!.approvedById,
          approvedAt: finalExportDetail!.approvedAt.toISOString(),
          ...(finalExportDetail!.approvalNote ? { note: finalExportDetail!.approvalNote } : {}),
        },
        originalFileName: finalExportDetail!.originalFileName,
        ...(finalExportDetail!.outputVariantId ? { outputVariantId: finalExportDetail!.outputVariantId } : {}),
      } : isSourceCleanup ? {
        kind: 'source-cleanup' as const,
        projectId: sourceCleanupDetail!.projectId,
        cleanupPlanId: sourceCleanupDetail!.id,
        cleanupPlanHash: sourceCleanupDetail!.planHash,
        sourceArtifactId: sourceCleanupDetail!.sourceArtifactId,
        sourceArtifactSha256:
          sourceCleanupDetail!.sourceArtifactSha256,
        sourceManifestId: sourceCleanupDetail!.sourceManifestId,
        outputArtifactId: sourceCleanupDetail!.outputArtifactId!,
        outputManifestId: sourceCleanupDetail!.outputManifestId!,
        strategy: sourceCleanupDetail!.selectedStrategy as
          'trim' | 'crop-reframe' | 'cover' | 'separation',
      } : isLongFormIndex ? {
        kind: 'long-form-index' as const,
        projectId: longFormDetail!.projectId,
        workflowId: longFormDetail!.id,
        sourceArtifactId: longFormDetail!.sourceArtifactId,
        sourceManifestId: longFormDetail!.sourceManifestId,
      } : isPerception ? {
        kind: 'perception-producer-run' as const,
        projectId: perceptionDetail!.projectId,
        projectVersionId: perceptionDetail!.projectVersionId,
        projectVersionHash: perceptionDetail!.projectVersionHash,
        sourceArtifactId: perceptionDetail!.sourceArtifactId,
        sourceSha256: perceptionDetail!.sourceSha256,
        editPlanSnapshotId: perceptionDetail!.editPlanSnapshotId,
        editPlanSnapshotHash: perceptionDetail!.editPlanSnapshotHash,
        sampleIntervalFrames: perceptionDetail!.sampleIntervalFrames,
        requestHash: perceptionDetail!.requestHash,
      } : isTemporal ? {
        kind: 'perception-temporal-run' as const,
        projectId: temporalDetail!.projectId,
        projectVersionId: temporalDetail!.projectVersionId,
        projectVersionHash: temporalDetail!.projectVersionHash,
        sourceArtifactId: temporalDetail!.sourceArtifactId,
        sourceSha256: temporalDetail!.sourceSha256,
        editPlanSnapshotId: temporalDetail!.editPlanSnapshotId,
        editPlanSnapshotHash: temporalDetail!.editPlanSnapshotHash,
        requestHash: temporalDetail!.requestHash,
      } : isFace ? {
        kind: 'perception-face-run' as const,
        projectId: faceDetail!.projectId,
        projectVersionId: faceDetail!.projectVersionId,
        projectVersionHash: faceDetail!.projectVersionHash,
        sourceArtifactId: faceDetail!.sourceArtifactId,
        sourceSha256: faceDetail!.sourceSha256,
        editPlanSnapshotId: faceDetail!.editPlanSnapshotId,
        editPlanSnapshotHash: faceDetail!.editPlanSnapshotHash,
        sampleIntervalFrames: faceDetail!.sampleIntervalFrames,
        requestHash: faceDetail!.requestHash,
        detectorProfile: faceDetail!.detectorProfile as 'yunet-v5-diagnostic' | 'openvino-face0204-v9' | 'openvino-face0204-v9-source',
        ...(faceDetail!.windowStartTimelineFrame !== null && faceDetail!.windowEndTimelineFrame !== null
          ? { window: Object.freeze({ startTimelineFrame: faceDetail!.windowStartTimelineFrame, endTimelineFrame: faceDetail!.windowEndTimelineFrame }) }
          : {}),
        ...(faceDetail!.windowStartSourceFrame !== null && faceDetail!.windowEndSourceFrame !== null
          ? { sourceWindow: Object.freeze({ startSourceFrame: faceDetail!.windowStartSourceFrame, endSourceFrame: faceDetail!.windowEndSourceFrame }) }
          : {}),
      } : {
        kind: 'project-director-run' as const,
        projectId: directorDetail!.projectId,
        baseVersionId: directorDetail!.baseVersionId,
        baseHash: directorDetail!.baseHash,
        resultVersionId: directorDetail!.resultVersionId,
        baseObjective: resolveStrategicObjective(directorDetail!.baseObjective).id,
        objective: resolveStrategicObjective(directorDetail!.objective).id,
        objectiveVersion: directorDetail!.objectiveVersion,
        rubricRef: directorDetail!.rubricRef,
        ...(directorDetail!.supersedesRunId
          ? { supersedesRunId: directorDetail!.supersedesRunId }
          : {}),
        ...(directorDetail!.desiredActionJson
          ? { desiredAction: parseDesiredAction(
              JSON.parse(directorDetail!.desiredActionJson) as unknown,
              resolveStrategicObjective(directorDetail!.objective).id,
            ) }
          : {}),
        ...(directorDetail!.delegatedUserId
          ? { delegatedUserId: directorDetail!.delegatedUserId }
          : {}),
        ...(directorDetail!.reason ? { reason: directorDetail!.reason } : {}),
      }),
    })
  } catch (error) {
    if (error instanceof DomainError && error.code === 'PERSISTENCE_CONFLICT') throw error
    throw new DomainError(
      'PERSISTENCE_CONFLICT',
      'Stored PublicOperation failed integrity validation',
      { operationId: row.id },
    )
  }
}

function hydrateClaim(row: StoredOperation): ClaimedPublicOperationRecord {
  const record = hydratePublicOperationRecord(row)
  if (
    row.status !== 'running' ||
    row.leaseOwner === null ||
    row.leaseExpiresAt === null ||
    row.heartbeatAt === null
  ) {
    throw new DomainError('PERSISTENCE_CONFLICT', 'Claimed PublicOperation lease is missing')
  }
  return Object.freeze({
    ...record,
    lease: Object.freeze({
      owner: row.leaseOwner,
      attempt: row.attempt,
      heartbeatAt: row.heartbeatAt.toISOString(),
      expiresAt: row.leaseExpiresAt.toISOString(),
    }),
  })
}

export async function persistOperationStatusEvents(
  transaction: PublicEventOutboxTransaction,
  previousStatus: PublicOperation['status'] | undefined,
  operation: Parameters<typeof createPublicOperationStatusEvents>[0]['operation'],
  createEventId: () => string,
): Promise<void> {
  await persistManyOperationStatusEvents(transaction, [{ previousStatus, operation }], createEventId)
}

export async function persistManyOperationStatusEvents(
  transaction: PublicEventOutboxTransaction,
  transitions: readonly Readonly<{
    previousStatus: PublicOperation['status'] | undefined
    operation: Parameters<typeof createPublicOperationStatusEvents>[0]['operation']
  }>[],
  createEventId: () => string,
): Promise<void> {
  const events = transitions.flatMap(({ previousStatus, operation }) => createPublicOperationStatusEvents({
    ...(previousStatus ? { previousStatus } : {}),
    operation,
    createEventId,
  }))
  await persistPublicEvents(transaction, events)
}

/**
 * A project is in `rendering-final` (or `completed`) because of a final export of its current Version. The project has ONE status,
 * but a Version has one export per output: another output's export of that very Version is admitted beside it with the status left
 * as it is, provided an export for another output put it there. A newer approved proxy can supersede a finished export,
 * while two operations for the same output must never run together or export the same approval twice.
 */
async function admitSiblingFinalExport(transaction: Prisma.TransactionClient, input: Readonly<{
  workspaceId: string; projectId: string; projectVersionId: string; operationId: string
  outputVariantId: string; outputAspectRatio: string
  proxyReviewId: string; proxyReviewHash: string
}>): Promise<boolean> {
  const finals = await transaction.v2ProjectFinalExportOperation.findMany({
    where: { workspaceId: input.workspaceId, projectId: input.projectId, projectVersionId: input.projectVersionId,
      operationId: { not: input.operationId }, operation: { status: { notIn: ['failed', 'canceled'] } } },
    select: { outputVariantId: true, outputAspectRatio: true, proxyReviewId: true, proxyReviewHash: true, operation: { select: { status: true } } },
  })
  const ofThisOutput = (row: Readonly<{ outputVariantId: string | null; outputAspectRatio: string }>) =>
    row.outputVariantId === input.outputVariantId || (row.outputVariantId === null && row.outputAspectRatio === input.outputAspectRatio)
  if (!finals.some((row) => !ofThisOutput(row)) || finals.some((row) => ofThisOutput(row) && (
    row.operation.status !== 'succeeded' || (row.proxyReviewId === input.proxyReviewId && row.proxyReviewHash === input.proxyReviewHash)
  ))) return false
  return await transaction.v2Project.count({ where: { id: input.projectId, workspaceId: input.workspaceId,
    currentVersionId: input.projectVersionId, status: { in: ['rendering-final', 'completed'] } } }) === 1
}

async function transitionCurrentProxyProject(
  transaction: Prisma.TransactionClient,
  operation: StoredOperation,
  from: readonly string[],
  status: string,
): Promise<boolean> {
  const context = operation.projectProxyRender
  if (operation.type !== 'project-proxy-render' || !context) return false
  // An explicit renderable snapshot is historical and does not own the project head.
  if (context.renderablePlanHash) return false
  // Acquire the project lock before the next statement takes its read snapshot.
  // A concurrent admission either finishes first and is visible to `none`, or
  // waits and must revalidate the status after this transition commits.
  await transaction.$queryRaw`SELECT id FROM projects WHERE id = ${context.projectId} FOR UPDATE`
  // The failure of one output's render does not fail a project whose other output of the same Version is still being rendered:
  // that render goes on to its own review, which needs the project where it is.
  const liveSiblings = status === 'failed' && context.outputVariantId
    ? [{ publicOperations: { none: {
        type: 'project-proxy-render', status: { in: ['queued', 'running', 'retrying', 'waiting'] },
        projectProxyRender: { is: { projectVersionId: context.projectVersionId, NOT: { outputVariantId: context.outputVariantId } } },
      } } }]
    : []
  const changed = await transaction.v2Project.updateMany({
    where: {
      id: context.projectId, workspaceId: operation.workspaceId,
      currentVersionId: context.projectVersionId, status: { in: [...from] },
      ...(liveSiblings.length > 0 ? { AND: liveSiblings } : {}),
      publicOperations: { none: {
        type: 'project-proxy-render',
        // A newer render supersedes this one only when it is for the SAME output: the renders of the other outputs of one Version
        // are siblings, not successors (a legacy row, made for no stated output, is superseded by any newer render of the Version).
        projectProxyRender: { is: { projectVersionId: context.projectVersionId,
          ...(context.outputVariantId ? { outputVariantId: context.outputVariantId } : {}) } },
        OR: [{ createdAt: { gt: operation.createdAt } }, { createdAt: operation.createdAt, id: { gt: operation.id } }],
      } },
    },
    data: { status },
  })
  return changed.count === 1
}

export async function readPublicOperation(
  client: Pick<Prisma.TransactionClient, 'v2PublicOperation'>,
  workspaceId: string,
  operationId: string,
): Promise<PublicOperationRecord | null> {
  const stored = await client.v2PublicOperation.findFirst({
    where: { id: operationId, workspaceId },
    include: OPERATION_INCLUDE,
  })
  return stored ? hydratePublicOperationRecord(stored) : null
}

export class PrismaPublicOperationRepository implements PublicOperationRepository {
  private readonly client: PrismaClient
  private readonly createEventId: () => string
  private readonly protectedPayloadCipherSource:
    | RecipeParameterCipher
    | (() => RecipeParameterCipher)
    | undefined

  constructor(
    client: PrismaClient,
    createEventId: () => string = randomUUID,
    protectedPayloadCipher?: RecipeParameterCipher | (() => RecipeParameterCipher),
  ) {
    this.client = client
    this.createEventId = createEventId
    this.protectedPayloadCipherSource = protectedPayloadCipher
  }

  private resolveProtectedPayloadCipher(): RecipeParameterCipher {
    if (!this.protectedPayloadCipherSource) {
      throw new DomainError('PERSISTENCE_NOT_CONFIGURED', 'Protected RenderInput persistence is not configured')
    }
    return typeof this.protectedPayloadCipherSource === 'function'
      ? this.protectedPayloadCipherSource()
      : this.protectedPayloadCipherSource
  }

  async cancel(input: {
    workspaceId: string
    operationId: string
    commandId: string
    authenticationAudit: Readonly<ApiAccessAuditContext>
    canceledAt: string
  }): Promise<PublicOperationRecord | null> {
    if (!ID_PATTERN.test(input.workspaceId) || !ID_PATTERN.test(input.operationId) || !ID_PATTERN.test(input.commandId)) {
      throw new DomainError('INVALID_PUBLIC_OPERATION', 'Cancellation target is invalid')
    }
    const audit = assertAuthenticationAudit(input.authenticationAudit, input.workspaceId)
    const requestedAt = parseCommandDate(input.canceledAt, 'canceledAt')
    return this.client.$transaction(async (transaction) => {
      const stored = await transaction.v2PublicOperation.findFirst({
        where: { id: input.operationId, workspaceId: input.workspaceId },
        include: OPERATION_INCLUDE,
      })
      if (!stored) return null
      const current = hydratePublicOperationRecord(stored)
      // A heartbeat committed after the request was stamped must not turn the cancel into a "time moved backwards" refusal.
      const canceledAt = new Date(cancellationInstant(current.operation, requestedAt.toISOString()))
      const canceled = cancelPublicOperation(current.operation, canceledAt.toISOString())
      if (canceled.status !== 'canceled' || stored.status === 'canceled') return current

      const updated = await transaction.v2PublicOperation.updateMany({
        where: {
          id: input.operationId,
          workspaceId: input.workspaceId,
          status: { in: ['queued', 'running', 'waiting', 'retrying'] },
          cancelable: true,
        },
        data: {
          status: canceled.status,
          phase: canceled.phase,
          cancelable: false,
          retryable: false,
          resultJson: null,
          errorCode: null,
          errorMessage: null,
          errorRetryable: null,
          completedAt: canceledAt,
          nextAttemptAt: null,
          deadLetteredAt: null,
          updatedAt: canceledAt,
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        },
      })
      const persisted = await transaction.v2PublicOperation.findFirst({
        where: { id: input.operationId, workspaceId: input.workspaceId },
        include: OPERATION_INCLUDE,
      })
      if (!persisted) return null
      const result = hydratePublicOperationRecord(persisted)
      if (updated.count === 1) {
        await transaction.v2PublicOperationControlCommand.create({
          data: {
            id: input.commandId,
            workspaceId: input.workspaceId,
            operationId: input.operationId,
            action: 'cancel',
            previousStatus: current.operation.status,
            resultStatus: result.operation.status,
            ...operationControlAuditData(audit),
            occurredAt: canceledAt,
          },
        })
        await persistOperationStatusEvents(
          transaction,
          current.operation.status,
          result.operation,
          this.createEventId,
        )
        return result
      }
      if (result.operation.status === 'canceled') return result
      if (isTerminalPublicOperation(result.operation)) return result
      throw new DomainError('PERSISTENCE_CONFLICT', 'PublicOperation cancellation collided')
    })
  }

  async retry(input: {
    workspaceId: string
    operationId: string
    commandId: string
    authenticationAudit: Readonly<ApiAccessAuditContext>
    requestedAt: string
    nextAttemptAt: string
  }): Promise<PublicOperationRecord | null> {
    if (!ID_PATTERN.test(input.workspaceId) || !ID_PATTERN.test(input.operationId) || !ID_PATTERN.test(input.commandId)) {
      throw new DomainError('INVALID_PUBLIC_OPERATION', 'Retry target is invalid')
    }
    const audit = assertAuthenticationAudit(input.authenticationAudit, input.workspaceId)
    const requestedAt = parseCommandDate(input.requestedAt, 'requestedAt')
    const nextAttemptAt = parseCommandDate(input.nextAttemptAt, 'nextAttemptAt')
    if (nextAttemptAt.getTime() <= requestedAt.getTime()) {
      throw new DomainError('INVALID_PUBLIC_OPERATION', 'Retry availability is invalid')
    }
    return this.client.$transaction(async (transaction) => {
      const stored = await transaction.v2PublicOperation.findFirst({
        where: { id: input.operationId, workspaceId: input.workspaceId },
        include: OPERATION_INCLUDE,
      })
      if (!stored) return null
      const current = hydratePublicOperationRecord(stored)
      const retried = retryPublicOperation(
        current.operation,
        requestedAt.toISOString(),
        nextAttemptAt.toISOString(),
      )
      if (retried.status === stored.status) return current

      const updated = await transaction.v2PublicOperation.updateMany({
        where: {
          id: input.operationId,
          workspaceId: input.workspaceId,
          status: stored.status,
          updatedAt: stored.updatedAt,
        },
        data: {
          status: retried.status,
          phase: retried.phase,
          cancelable: retried.cancelable,
          retryable: retried.retryable,
          maxAttempts: retried.maxAttempts,
          resultJson: null,
          errorCode: null,
          errorMessage: null,
          errorRetryable: null,
          startedAt: retried.startedAt ? new Date(retried.startedAt) : null,
          completedAt: null,
          nextAttemptAt: retried.nextAttemptAt ? new Date(retried.nextAttemptAt) : null,
          deadLetteredAt: null,
          updatedAt: requestedAt,
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        },
      })
      const persisted = await transaction.v2PublicOperation.findFirst({
        where: { id: input.operationId, workspaceId: input.workspaceId },
        include: OPERATION_INCLUDE,
      })
      if (!persisted) return null
      const result = hydratePublicOperationRecord(persisted)
      if (updated.count === 1) {
        if (stored.type === 'project-proxy-render' && !stored.projectProxyRender?.renderablePlanHash &&
          !await transitionCurrentProxyProject(
          transaction, stored, ['failed', 'rendering-proxy'], 'rendering-proxy',
        )) throw new DomainError('PROJECT_TRANSITION_REJECTED', 'Proxy retry no longer owns the current project version and operation')
        await transaction.v2PublicOperationControlCommand.create({
          data: {
            id: input.commandId,
            workspaceId: input.workspaceId,
            operationId: input.operationId,
            action: 'retry',
            previousStatus: current.operation.status,
            resultStatus: result.operation.status,
            ...operationControlAuditData(audit),
            occurredAt: requestedAt,
          },
        })
        await persistOperationStatusEvents(
          transaction,
          current.operation.status,
          result.operation,
          this.createEventId,
        )
        return result
      }
      if (!isTerminalPublicOperation(result.operation)) return result
      throw new DomainError('PERSISTENCE_CONFLICT', 'PublicOperation retry collided')
    })
  }

  private findStoredById(
    workspaceId: string,
    operationId: string,
  ): Promise<StoredOperation | null> {
    return this.client.v2PublicOperation.findFirst({
      where: { id: operationId, workspaceId },
      include: OPERATION_INCLUDE,
    })
  }

  async findById(
    workspaceId: string,
    operationId: string,
  ): Promise<PublicOperationRecord | null> {
    return readPublicOperation(this.client, workspaceId, operationId)
  }

  async list(input: PublicOperationListQuery): Promise<readonly PublicOperationRecord[]> {
    if (
      !ID_PATTERN.test(input.workspaceId) ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 101 ||
      (input.projectId !== undefined && !ID_PATTERN.test(input.projectId)) ||
      (input.targetId !== undefined && !ID_PATTERN.test(input.targetId))
    ) {
      throw new DomainError('INVALID_PUBLIC_OPERATION', 'Operation list query is invalid')
    }
    const afterDate = input.after
      ? parseCommandDate(input.after.createdAt, 'after.createdAt')
      : undefined
    if (input.after && !ID_PATTERN.test(input.after.id)) {
      throw new DomainError('INVALID_PUBLIC_OPERATION', 'Operation cursor is invalid')
    }
    const where: Prisma.V2PublicOperationWhereInput = {
      workspaceId: input.workspaceId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.type ? { type: input.type } : {}),
      ...(input.targetId ? { targetId: input.targetId } : {}),
      ...(input.deadLettered === true
        ? { deadLetteredAt: { not: null } }
        : input.deadLettered === false
          ? { deadLetteredAt: null }
          : {}),
      ...(input.after && afterDate
        ? {
            OR: [
              { createdAt: { lt: afterDate } },
              { createdAt: afterDate, id: { lt: input.after.id } },
            ],
          }
        : {}),
    }
    const rows = await this.client.v2PublicOperation.findMany({
      where,
      include: OPERATION_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: input.limit,
    })
    return rows.map(hydratePublicOperationRecord)
  }

  private findStoredReplay(
    workspaceId: string,
    clientId: string,
    idempotencyKey: string,
  ): Promise<StoredOperation | null> {
    return this.client.v2PublicOperation.findUnique({
      where: {
        workspaceId_clientId_idempotencyKey: {
          workspaceId,
          clientId,
          idempotencyKey,
        },
      },
      include: OPERATION_INCLUDE,
    })
  }

  async findReplay(input: {
    workspaceId: string
    clientId: string
    actorContextHash: string
    idempotencyKey: string
    requestFingerprint: string
  }): Promise<PublicOperationPersistenceResult | null> {
    const stored = await this.findStoredReplay(
      input.workspaceId,
      input.clientId,
      input.idempotencyKey,
    )
    if (!stored) return null
    const authenticationAudit = hydrateOperationAuthenticationAudit(stored)
    if (authenticationAudit.contextHash !== input.actorContextHash) {
      throw new DomainError(
        'IDEMPOTENCY_PAYLOAD_MISMATCH',
        'Idempotency key belongs to a different authentication context',
      )
    }
    if (stored.requestFingerprint !== input.requestFingerprint) {
      throw new DomainError(
        'IDEMPOTENCY_PAYLOAD_MISMATCH',
        'Idempotency key was already used with a different request',
        { operationId: stored.id },
      )
    }
    return { ...hydratePublicOperationRecord(stored), replayed: true }
  }

  async createOrReplay(input: {
    operation: PublicOperation
    authenticationAudit: Readonly<ApiAccessAuditContext>
    context: PublicOperationCreationContext
    idempotencyKey: string
    requestFingerprint: string
    traceId?: string
  }, serializationAttempt = 1): Promise<PublicOperationPersistenceResult> {
    assertPublicOperation(input.operation)
    const audit = assertAuthenticationAudit(
      input.authenticationAudit,
      input.operation.workspaceId,
    )
    if (
      audit.workspaceId !== input.operation.workspaceId ||
      audit.clientId !== input.operation.clientId
    ) throw new DomainError('AUTH_INVALID', 'PublicOperation actor audit is inconsistent')
    const renderContext = input.operation.type === 'artifact-render' && 'authorizationId' in input.context
      ? input.context
      : undefined
    const syntheticRenderContext = input.operation.type === 'synthetic-production-render' && input.context.kind === 'synthetic-production-render'
      ? input.context
      : undefined
    const ingestContext = input.operation.type === 'media-ingest' && 'uploadId' in input.context
      ? input.context
      : undefined
    const projectRenderContext = input.operation.type === 'project-proxy-render' && input.context.kind === 'project-proxy-render'
      ? input.context
      : undefined
    const projectReuseContext = input.operation.type === 'project-proxy-render' && input.context.kind === 'project-proxy-reuse'
      ? input.context
      : undefined
    const finalExportContext = input.operation.type === 'project-final-export' && input.context.kind === 'project-final-export'
      ? input.context
      : undefined
    const directorContext = input.operation.type === 'project-director-run' && input.context.kind === 'project-director-run'
      ? input.context
      : undefined
    const perceptionContext = input.operation.type === 'perception-producer-run' && input.context.kind === 'perception-producer-run'
      ? input.context
      : undefined
    const temporalContext = input.operation.type === 'perception-temporal-run' && input.context.kind === 'perception-temporal-run'
      ? input.context
      : undefined
    const faceContext = input.operation.type === 'perception-face-run' && input.context.kind === 'perception-face-run'
      ? input.context
      : undefined
    const producerContext = perceptionContext ?? temporalContext ?? faceContext
    const mediaTarget = input.operation.target.type === 'media-artifact'
      ? input.operation.target
      : undefined
    if (
      !(
        (input.operation.status === 'queued' && !projectReuseContext) ||
        (input.operation.status === 'succeeded' && Boolean(projectReuseContext))
      ) ||
      !SHA256_PATTERN.test(input.requestFingerprint) ||
      (input.traceId !== undefined && !/^[A-Za-z0-9_-]{8,100}$/.test(input.traceId)) ||
      (!renderContext && !syntheticRenderContext && !ingestContext && !projectRenderContext && !projectReuseContext && !finalExportContext && !directorContext && !producerContext) ||
      (!directorContext && !syntheticRenderContext && !producerContext && !mediaTarget) ||
      (perceptionContext && (
        input.operation.projectId !== perceptionContext.projectId ||
        input.operation.target.type !== 'project-version' ||
        input.operation.target.id !== perceptionContext.projectVersionId ||
        ![perceptionContext.projectId, perceptionContext.projectVersionId,
          perceptionContext.sourceArtifactId, perceptionContext.editPlanSnapshotId]
          .every((value) => ID_PATTERN.test(value)) ||
        ![perceptionContext.projectVersionHash, perceptionContext.sourceSha256,
          perceptionContext.editPlanSnapshotHash, perceptionContext.requestHash]
          .every((value) => SHA256_PATTERN.test(value)) ||
        perceptionContext.requestHash !== input.requestFingerprint ||
        !Number.isSafeInteger(perceptionContext.sampleIntervalFrames) ||
        perceptionContext.sampleIntervalFrames < 1 || perceptionContext.sampleIntervalFrames > 300
      )) ||
      (temporalContext && (
        input.operation.projectId !== temporalContext.projectId ||
        input.operation.target.type !== 'project-version' ||
        input.operation.target.id !== temporalContext.projectVersionId ||
        ![temporalContext.projectId, temporalContext.projectVersionId,
          temporalContext.sourceArtifactId, temporalContext.editPlanSnapshotId]
          .every((value) => ID_PATTERN.test(value)) ||
        ![temporalContext.projectVersionHash, temporalContext.sourceSha256,
          temporalContext.editPlanSnapshotHash, temporalContext.requestHash]
          .every((value) => SHA256_PATTERN.test(value)) ||
        temporalContext.requestHash !== input.requestFingerprint
      )) ||
      (faceContext && (
        input.operation.projectId !== faceContext.projectId ||
        input.operation.target.type !== 'project-version' ||
        input.operation.target.id !== faceContext.projectVersionId ||
        ![faceContext.projectId, faceContext.projectVersionId,
          faceContext.sourceArtifactId, faceContext.editPlanSnapshotId]
          .every((value) => ID_PATTERN.test(value)) ||
        ![faceContext.projectVersionHash, faceContext.sourceSha256,
          faceContext.editPlanSnapshotHash, faceContext.requestHash]
          .every((value) => SHA256_PATTERN.test(value)) ||
        faceContext.requestHash !== input.requestFingerprint ||
        !Number.isSafeInteger(faceContext.sampleIntervalFrames) ||
        faceContext.sampleIntervalFrames < 1 || faceContext.sampleIntervalFrames > 300 ||
        !validFaceProfileWindow(faceContext.detectorProfile ?? 'yunet-v5-diagnostic',
          faceContext.window?.startTimelineFrame ?? null, faceContext.window?.endTimelineFrame ?? null,
          faceContext.sourceWindow?.startSourceFrame ?? null, faceContext.sourceWindow?.endSourceFrame ?? null)
      )) ||
      (renderContext && (input.operation.projectId !== undefined || !SHA256_PATTERN.test(renderContext.inputHash) || !ID_PATTERN.test(renderContext.authorizationId))) ||
      (syntheticRenderContext && (
        input.operation.projectId !== syntheticRenderContext.projectId ||
        input.operation.target.type !== 'project-version' ||
        input.operation.target.id !== syntheticRenderContext.projectVersionId ||
        !syntheticRenderContext.renderInput ||
        ![syntheticRenderContext.projectId, syntheticRenderContext.projectVersionId,
          syntheticRenderContext.productionRunId, syntheticRenderContext.editPlanSnapshotId,
          syntheticRenderContext.outputArtifactId, syntheticRenderContext.outputManifestId]
          .every((value) => ID_PATTERN.test(value)) ||
        ![syntheticRenderContext.projectVersionHash, syntheticRenderContext.editPlanSnapshotHash,
          syntheticRenderContext.planHash, syntheticRenderContext.renderInputHash,
          syntheticRenderContext.propsHash, syntheticRenderContext.contextHash]
          .every((value) => SHA256_PATTERN.test(value)) ||
        !['proxy', 'final'].includes(syntheticRenderContext.outputKind) ||
        !['9:16', '16:9', '4:5', '1:1', '21:9'].includes(syntheticRenderContext.aspectRatio)
      )) ||
      (ingestContext && (
        input.operation.projectId !== ingestContext.projectId ||
        !/^[0-9a-f-]{36}$/.test(ingestContext.uploadId) ||
        ![ingestContext.projectId, ingestContext.sourceArtifactId, ingestContext.sourceManifestId].every((value) => ID_PATTERN.test(value)) ||
        ingestContext.sourceArtifactId !== input.operation.target.id || ingestContext.sourceManifestId !== mediaTarget?.manifestId ||
        ingestContext.originalFileName.trim().length < 1 || ingestContext.originalFileName.length > 240
      )) ||
      (projectRenderContext && (
        input.operation.projectId !== projectRenderContext.projectId ||
        ![projectRenderContext.projectId, projectRenderContext.projectVersionId, projectRenderContext.editPlanSnapshotId,
          projectRenderContext.sourceArtifactId, projectRenderContext.sourceManifestId,
          projectRenderContext.outputArtifactId, projectRenderContext.outputManifestId].every((value) => ID_PATTERN.test(value)) ||
        !SHA256_PATTERN.test(projectRenderContext.inputHash) ||
        !validColorPipelineBindings(projectRenderContext.colorPipelineBindings) ||
        projectRenderContext.outputArtifactId !== input.operation.target.id ||
        projectRenderContext.outputManifestId !== mediaTarget?.manifestId ||
        (projectRenderContext.outputVariantId !== undefined && !ID_PATTERN.test(projectRenderContext.outputVariantId)) ||
        projectRenderContext.originalFileName.trim().length < 1 || projectRenderContext.originalFileName.length > 240
        || (projectRenderContext.renderableSnapshot !== undefined && (
          ![projectRenderContext.renderableSnapshot.planId, projectRenderContext.renderableSnapshot.sourceId, projectRenderContext.renderableSnapshot.variantId].every((value) => ID_PATTERN.test(value)) ||
          !SHA256_PATTERN.test(projectRenderContext.renderableSnapshot.planHash) ||
          !SHA256_PATTERN.test(projectRenderContext.renderableSnapshot.sourceHash) ||
          !['localization', 'music-led-montage'].includes(projectRenderContext.renderableSnapshot.origin) ||
          projectRenderContext.renderableSnapshot.format.trim().length === 0
        ))
      )) ||
      (projectReuseContext && (
        input.operation.projectId !== projectReuseContext.projectId ||
        ![
          projectReuseContext.projectId, projectReuseContext.projectVersionId,
          projectReuseContext.editPlanSnapshotId, projectReuseContext.commandId,
          projectReuseContext.baseVersionId, projectReuseContext.reusedFromOperationId,
          projectReuseContext.sourceArtifactId, projectReuseContext.sourceManifestId,
          projectReuseContext.outputArtifactId, projectReuseContext.outputManifestId,
        ].every((value) => ID_PATTERN.test(value)) ||
        !SHA256_PATTERN.test(projectReuseContext.impactHash) ||
        !SHA256_PATTERN.test(projectReuseContext.inputHash) ||
        projectReuseContext.outputArtifactId !== input.operation.target.id ||
        projectReuseContext.outputManifestId !== mediaTarget?.manifestId ||
        (projectReuseContext.outputVariantId !== undefined && !ID_PATTERN.test(projectReuseContext.outputVariantId)) ||
        projectReuseContext.originalFileName.trim().length < 1 ||
        projectReuseContext.originalFileName.length > 240
      )) ||
      (finalExportContext && (
        input.operation.projectId !== finalExportContext.projectId ||
        ![finalExportContext.projectId, finalExportContext.projectVersionId, finalExportContext.editPlanSnapshotId,
          finalExportContext.directorRunId, finalExportContext.qualitySnapshotId,
          finalExportContext.proxyReviewId, finalExportContext.proxyArtifactId,
          finalExportContext.sourceArtifactId, finalExportContext.sourceManifestId,
          finalExportContext.outputArtifactId, finalExportContext.outputManifestId,
          finalExportContext.approval.actorId].every((value) => ID_PATTERN.test(value)) ||
        ![finalExportContext.projectVersionHash, finalExportContext.qualitySnapshotHash,
          finalExportContext.proxyReviewHash, finalExportContext.inputHash].every((value) => SHA256_PATTERN.test(value)) ||
        !validColorPipelineBindings(finalExportContext.colorPipelineBindings) ||
        finalExportContext.outputArtifactId !== input.operation.target.id ||
        finalExportContext.outputManifestId !== mediaTarget?.manifestId ||
        (finalExportContext.outputVariantId !== undefined && !ID_PATTERN.test(finalExportContext.outputVariantId)) ||
        (finalExportContext.directorInheritance !== undefined && (() => {
          // Sealed and consistent with the Version it claims to be inherited into: a malformed chain is no chain.
          try {
            const inheritance = parseDirectorRunInheritance(finalExportContext.directorInheritance)
            return inheritance.inheritedThroughVersionIds[0] !== finalExportContext.projectVersionId
          } catch { return true }
        })()) ||
        !['9:16', '16:9', '4:5', '1:1', '21:9'].includes(finalExportContext.outputSpec.aspectRatio) ||
        ![finalExportContext.outputSpec.width, finalExportContext.outputSpec.height, finalExportContext.outputSpec.fps].every((value) => Number.isSafeInteger(value) && value > 0) ||
        finalExportContext.outputSpec.width % 2 !== 0 || finalExportContext.outputSpec.height % 2 !== 0 ||
        finalExportContext.outputSpec.codec !== 'h264' ||
        finalExportContext.outputSpec.audioCodec !== 'aac' ||
        finalExportContext.outputSpec.container !== 'mp4' ||
        finalExportContext.outputSpec.quality !== 'final' ||
        finalExportContext.approval.actorType !== 'api-client' || Number.isNaN(Date.parse(finalExportContext.approval.approvedAt)) ||
        (finalExportContext.approval.note !== undefined && (finalExportContext.approval.note.length < 1 || finalExportContext.approval.note.length > 1000)) ||
        finalExportContext.originalFileName.trim().length < 1 || finalExportContext.originalFileName.length > 240
      )) ||
      (directorContext && (
        input.operation.projectId !== directorContext.projectId ||
        input.operation.target.type !== 'project-version' ||
        input.operation.target.id !== directorContext.resultVersionId ||
        ![directorContext.projectId, directorContext.baseVersionId,
          directorContext.resultVersionId].every((value) => ID_PATTERN.test(value)) ||
        !SHA256_PATTERN.test(directorContext.baseHash) ||
        !validDirectorObjectiveBinding(directorContext) ||
        (directorContext.supersedesRunId !== undefined &&
          !ID_PATTERN.test(directorContext.supersedesRunId)) ||
        (directorContext.desiredAction !== undefined &&
          stableSerialize(parseDesiredAction(
            directorContext.desiredAction,
            directorContext.objective,
          )) !== stableSerialize(directorContext.desiredAction)) ||
        (directorContext.reason !== undefined &&
          (directorContext.reason.trim().length < 1 || directorContext.reason.length > 1000)) ||
        (directorContext.delegatedUserId !== undefined &&
          !ID_PATTERN.test(directorContext.delegatedUserId))
      )) ||
      input.idempotencyKey.length < 1 ||
      input.idempotencyKey.length > 128
    ) {
      throw new DomainError('INVALID_PUBLIC_OPERATION', 'Queued operation persistence input is invalid')
    }
    try {
      return await this.client.$transaction(async (transaction) => {
        const existing = await transaction.v2PublicOperation.findUnique({
          where: {
            workspaceId_clientId_idempotencyKey: {
              workspaceId: input.operation.workspaceId,
              clientId: input.operation.clientId,
              idempotencyKey: input.idempotencyKey,
            },
          },
          include: OPERATION_INCLUDE,
        })
        if (existing) {
          if (existing.requestFingerprint !== input.requestFingerprint) {
            throw new DomainError(
              'IDEMPOTENCY_PAYLOAD_MISMATCH',
              'Idempotency key was already used with a different request',
              { operationId: existing.id },
            )
          }
          const existingAudit = hydrateOperationAuthenticationAudit(existing)
          if (existingAudit.contextHash !== audit.contextHash) {
            throw new DomainError(
              'IDEMPOTENCY_PAYLOAD_MISMATCH',
              'Idempotency key belongs to a different authentication context',
            )
          }
          return { ...hydratePublicOperationRecord(existing), replayed: true }
        }

        let reusedColorPipelineBindingsJson: string | undefined
        let reusedRenderMap: NonNullable<Awaited<ReturnType<typeof readSafeReusableProxyReceipt>>>['map'] | undefined
        let revalidateInlineReuseContext: (() => Promise<void>) | undefined
        // The stable State variant the persisted verdict admitted for this render or export: the row is written with it.
        let admittedOutputVariantId: string | undefined
        let ingestUploadKind: 'video' | 'audio' | 'image' | undefined
        let persistedSyntheticRenderContext: SyntheticProductionRenderContext | undefined
        if (syntheticRenderContext) {
          const protectedPayloadCipher = this.resolveProtectedPayloadCipher()
          const payload = createRenderInputPayload(syntheticRenderContext.renderInput!)
          const contextBody = {
            schemaVersion: 'synthetic-production-render-context/v1' as const,
            operationId: input.operation.id,
            workspaceId: input.operation.workspaceId,
            projectId: syntheticRenderContext.projectId,
            projectVersionId: syntheticRenderContext.projectVersionId,
            projectVersionHash: syntheticRenderContext.projectVersionHash,
            productionRunId: syntheticRenderContext.productionRunId,
            editPlanSnapshotId: syntheticRenderContext.editPlanSnapshotId,
            editPlanSnapshotHash: syntheticRenderContext.editPlanSnapshotHash,
            planHash: syntheticRenderContext.planHash,
            outputKind: syntheticRenderContext.outputKind,
            aspectRatio: syntheticRenderContext.aspectRatio,
            renderInputRef: payload.ref,
            renderInputHash: payload.inputHash,
            propsHash: syntheticRenderContext.propsHash,
            outputArtifactId: syntheticRenderContext.outputArtifactId,
            outputManifestId: syntheticRenderContext.outputManifestId,
            contextHash: syntheticRenderContext.contextHash,
          }
          assertSyntheticProductionRenderContext(contextBody)
          if (
            payload.ref !== syntheticRenderContext.renderInputRef ||
            payload.inputHash !== syntheticRenderContext.renderInputHash ||
            syntheticRenderContext.renderInput!.composition.propsHash !== syntheticRenderContext.propsHash ||
            syntheticRenderContext.renderInput!.plan.versionId !== syntheticRenderContext.projectVersionId ||
            syntheticRenderContext.renderInput!.output.aspectRatio !== syntheticRenderContext.aspectRatio
          ) {
            throw new DomainError('INVALID_PUBLIC_OPERATION', 'Synthetic RenderInput does not match its operation binding')
          }
          const [run, currentProject, snapshot] = await Promise.all([
            transaction.v2SyntheticProductionRun.findFirst({
              where: {
                id: syntheticRenderContext.productionRunId,
                workspaceId: input.operation.workspaceId,
                projectId: syntheticRenderContext.projectId,
                projectVersionId: syntheticRenderContext.projectVersionId,
                editPlanSnapshotId: syntheticRenderContext.editPlanSnapshotId,
                planHash: syntheticRenderContext.planHash,
                status: { in: ['compiled', 'rendering'] },
              },
              select: { id: true },
            }),
            transaction.v2Project.findFirst({
              where: {
                id: syntheticRenderContext.projectId,
                workspaceId: input.operation.workspaceId,
                currentVersionId: syntheticRenderContext.projectVersionId,
                currentVersion: { baseHash: syntheticRenderContext.projectVersionHash },
              },
              select: { id: true },
            }),
            transaction.v2ProjectSnapshot.findFirst({
              where: {
                id: syntheticRenderContext.editPlanSnapshotId,
                workspaceId: input.operation.workspaceId,
                projectId: syntheticRenderContext.projectId,
                kind: 'edit-plan',
                contentHash: syntheticRenderContext.editPlanSnapshotHash,
              },
              select: { id: true },
            }),
          ])
          if (!run || !currentProject || !snapshot) {
            throw new DomainError('VERSION_CONFLICT', 'Synthetic render source changed before operation persistence')
          }
          const storedPayload = await transaction.v2RenderInputPayload.findUnique({
            where: { workspaceId_ref: { workspaceId: input.operation.workspaceId, ref: payload.ref } },
          })
          if (storedPayload) {
            const opened = await protectedPayloadCipher.open({
              algorithm: storedPayload.algorithm as 'aes-256-gcm',
              keyId: storedPayload.keyId,
              nonce: storedPayload.nonce,
              ciphertext: storedPayload.ciphertext,
              authTag: storedPayload.authTag,
            }, renderInputCipherContext(input.operation.workspaceId, payload.ref))
            if (
              storedPayload.inputHash !== payload.inputHash ||
              storedPayload.canonicalByteSize !== payload.canonicalByteSize ||
              opened !== payload.canonicalJson
            ) throw new DomainError('PERSISTENCE_CONFLICT', 'Protected synthetic RenderInput collided with different content')
          } else {
            const sealed = await protectedPayloadCipher.seal(
              payload.canonicalJson,
              renderInputCipherContext(input.operation.workspaceId, payload.ref),
            )
            await transaction.v2RenderInputPayload.create({
              data: {
                ref: payload.ref,
                workspaceId: input.operation.workspaceId,
                inputHash: payload.inputHash,
                canonicalByteSize: payload.canonicalByteSize,
                algorithm: sealed.algorithm,
                keyId: sealed.keyId,
                nonce: sealed.nonce,
                ciphertext: sealed.ciphertext,
                authTag: sealed.authTag,
                createdAt: new Date(input.operation.createdAt),
              },
            })
          }
          persistedSyntheticRenderContext = Object.freeze(contextBody)
        }
        if (ingestContext) {
          const upload = await transaction.v2MediaUpload.findFirst({
            where: {
              id: ingestContext.uploadId,
              workspaceId: input.operation.workspaceId,
              clientId: input.operation.clientId,
              projectId: ingestContext.projectId,
              status: 'verified',
              rightsConfirmed: true,
            },
            select: { id: true, fileName: true, kind: true },
          })
          if (!upload || upload.fileName !== ingestContext.originalFileName) {
            throw new DomainError('MEDIA_UPLOAD_TRANSITION_REJECTED', 'Verified upload cannot be attached to this ingest operation')
          }
          if (!['video', 'audio', 'image'].includes(upload.kind)) {
            throw new DomainError('PERSISTENCE_CONFLICT', 'Verified upload kind is invalid')
          }
          ingestUploadKind = upload.kind as 'video' | 'audio' | 'image'
        }
        if (projectRenderContext) {
          // The same persisted `render` verdict the enqueue and the worker applied, on the exact Version the context names and for
          // the output it names (a context without one is the State's only output; a State with several refuses it).
          const admitted = await requirePersistedOutputConsumptionV3(transaction, { workspaceId: input.operation.workspaceId,
            projectId: projectRenderContext.projectId, versionId: projectRenderContext.projectVersionId, purpose: 'render',
            ...(projectRenderContext.outputVariantId !== undefined ? { variantId: projectRenderContext.outputVariantId } : {}) })
          admittedOutputVariantId = admitted.seal.variantId
          const [source, renderableSnapshot, colorPipelines] = await Promise.all([transaction.v2Project.findFirst({
            where: { id: projectRenderContext.projectId, workspaceId: input.operation.workspaceId },
            include: {
              versions: {
                where: { id: projectRenderContext.projectVersionId, ...(projectRenderContext.renderableSnapshot ? {} : { editPlanSnapshotId: projectRenderContext.editPlanSnapshotId }) },
                take: 1,
              },
              mediaAssets: {
                where: { artifactId: projectRenderContext.sourceArtifactId, role: 'source-master' },
                include: { artifact: { include: { manifests: { where: { id: projectRenderContext.sourceManifestId }, take: 1 } } } },
                take: 1,
              },
            },
          }), projectRenderContext.renderableSnapshot ? transaction.v2RenderablePlanSnapshot.findFirst({ where: {
            workspaceId: input.operation.workspaceId,
            projectId: projectRenderContext.projectId,
            projectVersionId: projectRenderContext.projectVersionId,
            planId: projectRenderContext.renderableSnapshot.planId,
            planHash: projectRenderContext.renderableSnapshot.planHash,
            origin: projectRenderContext.renderableSnapshot.origin,
            sourceId: projectRenderContext.renderableSnapshot.sourceId,
            sourceHash: projectRenderContext.renderableSnapshot.sourceHash,
          } }) : Promise.resolve(null), transaction.v2ColorPipelineCompilation.findMany({
            where: { workspaceId: input.operation.workspaceId, projectId: projectRenderContext.projectId,
              id: { in: projectRenderContext.colorPipelineBindings.map((binding) => binding.compilationId) } },
            select: { id: true, sourceArtifactId: true, sourceManifestId: true, compilationHash: true, pipelineHash: true },
          })])
          if (!source || source.versions.length !== 1 || source.mediaAssets.length !== 1 || source.mediaAssets[0]!.artifact.manifests.length !== 1 ||
            (projectRenderContext.renderableSnapshot !== undefined && !renderableSnapshot) ||
            colorPipelines.length !== projectRenderContext.colorPipelineBindings.length ||
            projectRenderContext.colorPipelineBindings.some((binding) => !colorPipelines.some((row) =>
              row.id === binding.compilationId && row.sourceArtifactId === binding.sourceArtifactId &&
              row.sourceManifestId === binding.sourceManifestId && row.compilationHash === binding.compilationHash &&
              row.pipelineHash === binding.pipelineHash))) {
            throw new DomainError('PERSISTENCE_CONFLICT', 'Project proxy render source is not immutable and available')
          }
        }
        if (projectReuseContext) {
          // The output the unchanged reuse is FOR: the persisted `render` verdict of the child Version (a context without an output
          // is the State's only output). The base proxy it carries over must be this output's, never another output's.
          const reuseConsumption = await requirePersistedOutputConsumptionV3(transaction, { workspaceId: input.operation.workspaceId,
            projectId: projectReuseContext.projectId, versionId: projectReuseContext.projectVersionId, purpose: 'render',
            ...(projectReuseContext.outputVariantId !== undefined ? { variantId: projectReuseContext.outputVariantId } : {}) })
          admittedOutputVariantId = reuseConsumption.seal.variantId
          const baseProxyLegacy = await legacyProxyBelongsToOutput(transaction, { workspaceId: input.operation.workspaceId,
            projectId: projectReuseContext.projectId, versionId: projectReuseContext.baseVersionId, outputVariantId: admittedOutputVariantId })
          const baseProxyOfOutput = baseProxyLegacy
            ? { OR: [{ outputVariantId: admittedOutputVariantId }, { outputVariantId: null }] }
            : { outputVariantId: admittedOutputVariantId }
          const [version, baseVersion, reusedOperation, artifact, manifest] = await Promise.all([
            transaction.v2ProjectVersion.findFirst({
              where: {
                id: projectReuseContext.projectVersionId,
                workspaceId: input.operation.workspaceId,
                projectId: projectReuseContext.projectId,
                editPlanSnapshotId: projectReuseContext.editPlanSnapshotId,
                currentForProjects: {
                  some: {
                    id: projectReuseContext.projectId,
                    workspaceId: input.operation.workspaceId,
                  },
                },
              },
              include: { command: true, editPlanSnapshot: true },
            }),
            transaction.v2ProjectVersion.findFirst({
              where: { id: projectReuseContext.baseVersionId, workspaceId: input.operation.workspaceId, projectId: projectReuseContext.projectId },
              include: { editPlanSnapshot: true },
            }),
            transaction.v2ProjectProxyRenderOperation.findFirst({
              where: {
                operationId: projectReuseContext.reusedFromOperationId,
                workspaceId: input.operation.workspaceId,
                projectId: projectReuseContext.projectId,
                projectVersionId: projectReuseContext.baseVersionId,
                sourceArtifactId: projectReuseContext.sourceArtifactId,
                sourceManifestId: projectReuseContext.sourceManifestId,
                outputArtifactId: projectReuseContext.outputArtifactId,
                outputManifestId: projectReuseContext.outputManifestId,
                ...baseProxyOfOutput,
                operation: { status: 'succeeded', phase: 'completed' },
              },
              select: { colorPipelineBindingsJson: true },
            }),
            transaction.v2MediaArtifact.findFirst({
              where: {
                id: projectReuseContext.outputArtifactId,
                workspaceId: input.operation.workspaceId,
                status: 'available',
              },
              select: { id: true },
            }),
            transaction.v2MediaArtifactManifest.findFirst({
              where: {
                id: projectReuseContext.outputManifestId,
                workspaceId: input.operation.workspaceId,
                artifactId: projectReuseContext.outputArtifactId,
              },
              select: { id: true },
            }),
          ])
          const impact = version?.command
            ? parseStoredCommandImpact(version.command.payloadJson)
            : undefined
          if (
            !version || !version.command || !reusedOperation || !artifact || !manifest || !impact ||
            version.parentVersionId !== projectReuseContext.baseVersionId ||
            version.command.id !== projectReuseContext.commandId ||
            version.command.type !== 'manual-edit' ||
            version.command.baseVersionId !== projectReuseContext.baseVersionId ||
            impact.commandId !== projectReuseContext.commandId ||
            impact.baseVersionId !== projectReuseContext.baseVersionId ||
            impact.resultVersionId !== projectReuseContext.projectVersionId ||
            impact.impactHash !== projectReuseContext.impactHash ||
            impact.renderSemanticsChanged || impact.changeKinds.length !== 1 ||
            impact.changeKinds[0] !== 'selection' || impact.affectedArtifacts.length !== 0 ||
            impact.minimalRenders.length !== 0
          ) {
            throw new DomainError(
              'PERSISTENCE_CONFLICT',
              'Project proxy reuse is not bound to an unchanged immutable Command and completed base proxy',
            )
          }

          // Reconstruct the only admitted no-render edit from the actual base
          // snapshot. Impact booleans alone cannot certify unchanged geometry.
          if (!baseVersion?.editPlanSnapshot || !version.editPlanSnapshot ||
              version.command.baseHash !== baseVersion.baseHash || version.sequence !== baseVersion.sequence + 1) {
            throw new DomainError('PERSISTENCE_CONFLICT', 'Proxy reuse requires exact base and child plans')
          }
          const payload = parseStoredRecord(version.command.payloadJson, 'proxy reuse Command payload')
          const gesture = payload.operation as Record<string, unknown> | undefined
          if (payload.action !== 'apply' || !gesture || gesture.kind !== 'select' ||
              typeof gesture.clipId !== 'string' || typeof payload.variantId !== 'string' ||
              payload.targetId !== gesture.clipId || payload.expectedRevision !== baseVersion.sequence) {
            throw new DomainError('PERSISTENCE_CONFLICT', 'Proxy reuse requires the actual selection Command')
          }
          const planFromRow = (row: typeof version.editPlanSnapshot, versionId: string) => {
            const plan = parseStoredRecord(row.contentJson, 'proxy reuse EditPlan')
            if (row.workspaceId !== input.operation.workspaceId || row.projectId !== projectReuseContext.projectId ||
                row.kind !== 'edit-plan' || row.schemaVersion !== 2 || plan.projectVersionId !== versionId ||
                calculateCanonicalHash(plan) !== row.contentHash) {
              throw new DomainError('PERSISTENCE_CONFLICT', 'Proxy reuse plan scope or seal mismatch')
            }
            return plan
          }
          const basePlan = planFromRow(baseVersion.editPlanSnapshot, projectReuseContext.baseVersionId)
          const childPlan = planFromRow(version.editPlanSnapshot, projectReuseContext.projectVersionId)
          let expectedPlan: Readonly<Record<string, unknown>>
          try {
            expectedPlan = materializeManualEditPlan({ editPlan: basePlan,
              operation: { kind: 'select', clipId: gesture.clipId },
              newVersionId: projectReuseContext.projectVersionId, createdAt: version.createdAt.toISOString(),
              availableAssetIds: [], variantId: payload.variantId })
          } catch {
            throw new DomainError('PERSISTENCE_CONFLICT', 'Proxy reuse selection cannot materialize its actual base')
          }
          if (stableSerialize(expectedPlan) !== stableSerialize(childPlan)) {
            throw new DomainError('PERSISTENCE_CONFLICT', 'Proxy reuse child changed render content')
          }
          parseColorPipelineBindings(reusedOperation.colorPipelineBindingsJson)
          revalidateInlineReuseContext = async () => {
            const [childNow, baseNow, detailNow] = await Promise.all([
              transaction.v2ProjectVersion.findFirst({ where: {
                id: projectReuseContext.projectVersionId, workspaceId: input.operation.workspaceId,
                projectId: projectReuseContext.projectId, editPlanSnapshotId: projectReuseContext.editPlanSnapshotId,
                currentForProjects: { some: { id: projectReuseContext.projectId, workspaceId: input.operation.workspaceId } },
              }, include: { command: true, editPlanSnapshot: true } }),
              transaction.v2ProjectVersion.findFirst({ where: { id: projectReuseContext.baseVersionId,
                workspaceId: input.operation.workspaceId, projectId: projectReuseContext.projectId },
              include: { editPlanSnapshot: true } }),
              transaction.v2ProjectProxyRenderOperation.findFirst({ where: {
                operationId: projectReuseContext.reusedFromOperationId, workspaceId: input.operation.workspaceId,
                projectId: projectReuseContext.projectId, projectVersionId: projectReuseContext.baseVersionId,
                sourceArtifactId: projectReuseContext.sourceArtifactId, sourceManifestId: projectReuseContext.sourceManifestId,
                outputArtifactId: projectReuseContext.outputArtifactId, outputManifestId: projectReuseContext.outputManifestId,
                ...baseProxyOfOutput,
                operation: { status: 'succeeded', phase: 'completed' },
              }, select: { colorPipelineBindingsJson: true } }),
            ])
            if (!childNow?.command || !baseNow || !detailNow ||
                childNow.parentVersionId !== version.parentVersionId || childNow.sequence !== version.sequence ||
                childNow.createdAt.getTime() !== version.createdAt.getTime() ||
                childNow.command.id !== version.command!.id || childNow.command.type !== version.command!.type ||
                childNow.command.baseVersionId !== version.command!.baseVersionId ||
                childNow.command.baseHash !== version.command!.baseHash || childNow.command.payloadJson !== version.command!.payloadJson ||
                childNow.editPlanSnapshot.contentHash !== version.editPlanSnapshot.contentHash ||
                childNow.editPlanSnapshot.contentJson !== version.editPlanSnapshot.contentJson ||
                baseNow.baseHash !== baseVersion.baseHash || baseNow.sequence !== baseVersion.sequence ||
                baseNow.editPlanSnapshot.contentHash !== baseVersion.editPlanSnapshot.contentHash ||
                baseNow.editPlanSnapshot.contentJson !== baseVersion.editPlanSnapshot.contentJson ||
                detailNow.colorPipelineBindingsJson !== reusedOperation.colorPipelineBindingsJson) {
              throw new DomainError('PERSISTENCE_CONFLICT', 'Inline reuse Command or source context changed')
            }
          }
          const safeReuse = await readSafeReusableProxyReceipt(transaction, {
            workspaceId: input.operation.workspaceId,
            projectId: projectReuseContext.projectId,
            baseVersionId: projectReuseContext.baseVersionId,
            operationId: projectReuseContext.reusedFromOperationId,
            artifactId: projectReuseContext.outputArtifactId,
            manifestId: projectReuseContext.outputManifestId,
            outputVariantId: admittedOutputVariantId,
            sourceArtifactId: projectReuseContext.sourceArtifactId,
            plan: basePlan as unknown as Parameters<typeof lockProxySourceArtifacts>[1]['plan'],
          })
          if (!safeReuse) throw new DomainError('PERSISTENCE_CONFLICT',
            'Project proxy reuse has no compatible subtitle-suppression receipt')
          if (safeReuse.map.fps !== childPlan.fps || safeReuse.map.durationFrames !== childPlan.durationFrames) {
            throw new DomainError('PERSISTENCE_CONFLICT', 'Proxy reuse map clock differs from unchanged plan')
          }
          await revalidateInlineReuseContext()
          await assertInlineProxySourceAuthority(transaction, { workspaceId: input.operation.workspaceId, ...projectReuseContext,
            variantId: admittedOutputVariantId })
          reusedColorPipelineBindingsJson = reusedOperation.colorPipelineBindingsJson
          reusedRenderMap = safeReuse.map
        }
        if (finalExportContext) {
          // The owner transaction applies the same persisted `final` verdict the enqueue and the worker applied, on the exact
          // Version the context names (the light reader: sealed Version + State rows only, never the audit rebuild). A Version
          // the verdict does not admit for a final export is refused with its published reason before any approval is read.
          const admittedFinal = await requirePersistedOutputConsumptionV3(transaction, { workspaceId: input.operation.workspaceId,
            projectId: finalExportContext.projectId, versionId: finalExportContext.projectVersionId, purpose: 'final',
            ...(finalExportContext.outputVariantId !== undefined ? { variantId: finalExportContext.outputVariantId } : {}) })
          // The OutputSpec this export was approved with is the preset of the output's own aspect ratio, never another output's.
          if (admittedFinal.aspectRatio !== finalExportContext.outputSpec.aspectRatio) {
            throw new DomainError('PERSISTENCE_CONFLICT', 'Final export OutputSpec is not the aspect ratio of the output it is approved for')
          }
          admittedOutputVariantId = admittedFinal.seal.variantId
          // W70 readiness. The DirectorRun is the Version's own, or the one an ancestor reached through exception Commands only; the chain
          // the context names must be exactly the one the persisted Versions and Commands give now (a moved chain is no admission).
          const directorWalk = await readDirectorInheritanceWalk(transaction, {
            workspaceId: input.operation.workspaceId, projectId: finalExportContext.projectId, versionId: finalExportContext.projectVersionId })
          if (directorWalk.kind === 'blocked') {
            throw new DomainError('EDITORIAL_ACCEPTANCE_FAILED', 'Final export Version does not inherit the quality of a DirectorRun', {
              reason: 'director-run-not-inherited', inheritanceReason: directorWalk.reason, versionId: directorWalk.versionId,
              ...(directorWalk.commandId ? { commandId: directorWalk.commandId } : {}), ...(directorWalk.commandType ? { commandType: directorWalk.commandType } : {}) })
          }
          if ((directorWalk.kind !== 'direct' && directorWalk.kind !== 'inherited') ||
              !directorRunInheritanceEquals(directorWalk.kind === 'inherited' ? directorWalk.inheritance : null, finalExportContext.directorInheritance ?? null)) {
            throw new DomainError('EDITORIAL_ACCEPTANCE_FAILED', 'Final export Director run inheritance is not the chain of this Version', {
              reason: 'director-inheritance-moved', versionId: finalExportContext.projectVersionId })
          }
          const directorResultVersionId = directorWalk.kind === 'inherited' ? directorWalk.inheritance.directorResultVersionId : finalExportContext.projectVersionId
          const [source, colorPipelines] = await Promise.all([transaction.v2Project.findFirst({
            where: {
              id: finalExportContext.projectId,
              workspaceId: input.operation.workspaceId,
              currentVersionId: finalExportContext.projectVersionId,
            },
            include: {
              versions: {
                where: {
                  id: finalExportContext.projectVersionId,
                  baseHash: finalExportContext.projectVersionHash,
                  editPlanSnapshotId: finalExportContext.editPlanSnapshotId,
                },
                take: 1,
              },
              directorRuns: {
                where: {
                  id: finalExportContext.directorRunId,
                  resultVersionId: directorResultVersionId,
                  qualitySnapshotId: finalExportContext.qualitySnapshotId,
                  status: 'succeeded',
                },
                include: { qualitySnapshot: true },
                take: 1,
              },
              proxyReviews: {
                where: {
                  id: finalExportContext.proxyReviewId,
                  projectVersionId: finalExportContext.projectVersionId,
                  reviewHash: finalExportContext.proxyReviewHash,
                  proxyArtifactId: finalExportContext.proxyArtifactId,
                  status: 'ready-for-final',
                  finalAllowed: true,
                },
                take: 1,
              },
              mediaAssets: {
                where: { artifactId: finalExportContext.sourceArtifactId, role: 'source-master' },
                include: { artifact: { include: { manifests: { where: { id: finalExportContext.sourceManifestId }, take: 1 } } } },
                take: 1,
              },
            },
          }), transaction.v2ColorPipelineCompilation.findMany({
            where: { workspaceId: input.operation.workspaceId, projectId: finalExportContext.projectId,
              id: { in: finalExportContext.colorPipelineBindings.map((binding) => binding.compilationId) } },
            select: { id: true, sourceArtifactId: true, sourceManifestId: true, compilationHash: true, pipelineHash: true },
          })])
          if (
            !source || source.versions.length !== 1 || source.directorRuns.length !== 1 ||
            source.proxyReviews.length !== 1 || source.mediaAssets.length !== 1 ||
            source.mediaAssets[0]!.artifact.manifests.length !== 1 ||
            source.directorRuns[0]!.qualitySnapshot.contentHash !== finalExportContext.qualitySnapshotHash ||
            colorPipelines.length !== finalExportContext.colorPipelineBindings.length ||
            finalExportContext.colorPipelineBindings.some((binding) => !colorPipelines.some((row) =>
              row.id === binding.compilationId && row.sourceArtifactId === binding.sourceArtifactId &&
              row.sourceManifestId === binding.sourceManifestId && row.compilationHash === binding.compilationHash &&
              row.pipelineHash === binding.pipelineHash))
          ) {
            throw new DomainError('EDITORIAL_ACCEPTANCE_FAILED', 'Final export source, DirectorRun or QualityReport is no longer current and approved')
          }
        }

        if (directorContext) {
          const project = await transaction.v2Project.findFirst({
            where: {
              id: directorContext.projectId,
              workspaceId: input.operation.workspaceId,
              currentVersionId: directorContext.baseVersionId,
              objective: directorContext.baseObjective,
              currentVersion: { baseHash: directorContext.baseHash },
            },
            include: {
              directorRuns: {
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                take: 1,
                include: { qualitySnapshot: true },
              },
            },
          })
          if (!project) {
            throw new DomainError(
              'VERSION_CONFLICT',
              'Director objective source changed before operation persistence',
            )
          }
          const latestRun = project.directorRuns[0]
          const latestQuality = latestRun
            ? parseStoredRecord(
                latestRun.qualitySnapshot.contentJson,
                'Director quality report',
              )
            : undefined
          const binding = bindDirectorObjective({
            objective: directorContext.objective,
            supersede: directorContext.desiredAction !== undefined,
            ...(latestRun
              ? {
                  previous: {
                    runId: latestRun.id,
                    objective: resolveStrategicObjective(latestRun.objective).id,
                    objectiveVersion: latestRun.objectiveVersion,
                    rubricRef: latestRun.rubricRef,
                    ...(latestRun.supersedesRunId
                      ? { supersedesRunId: latestRun.supersedesRunId }
                      : {}),
                    approved: ['approved', 'approved-with-warnings'].includes(
                      String(latestQuality?.status),
                    ),
                  },
                }
              : {}),
          })
          if (
            binding.objectiveVersion !== directorContext.objectiveVersion ||
            binding.rubricRef !== directorContext.rubricRef ||
            binding.supersedesRunId !== directorContext.supersedesRunId ||
            (directorContext.objective !== directorContext.baseObjective &&
              !directorContext.reason)
          ) throw new DomainError(
            'PERSISTENCE_CONFLICT',
            'Director objective transition is inconsistent',
          )
          if (directorContext.desiredAction !== undefined) {
            parseDesiredAction(directorContext.desiredAction, directorContext.objective)
          } else if (directorContext.objective !== directorContext.baseObjective) {
            throw new DomainError(
              'PERSISTENCE_CONFLICT',
              'Director objective change has no canonical desired action',
            )
          }
        }

        if (producerContext) {
          await lockProducerPublishProject(transaction, producerContext.projectId, input.operation.workspaceId)
          await lockProducerPublishSource(transaction, producerContext.sourceArtifactId, input.operation.workspaceId)
          const [project, version, attached, artifact] = await Promise.all([
            transaction.v2Project.findFirst({
              where: { id: producerContext.projectId, workspaceId: input.operation.workspaceId,
                currentVersionId: producerContext.projectVersionId },
              select: { id: true, locale: true },
            }),
            transaction.v2ProjectVersion.findFirst({
              where: { id: producerContext.projectVersionId, workspaceId: input.operation.workspaceId,
                projectId: producerContext.projectId, baseHash: producerContext.projectVersionHash,
                editPlanSnapshotId: producerContext.editPlanSnapshotId },
              include: { editPlanSnapshot: true },
            }),
            transaction.v2ProjectMediaAsset.findFirst({
              where: { workspaceId: input.operation.workspaceId, projectId: producerContext.projectId,
                artifactId: producerContext.sourceArtifactId, role: 'source-master' },
              select: { id: true },
            }),
            transaction.v2MediaArtifact.findFirst({
              where: { id: producerContext.sourceArtifactId, workspaceId: input.operation.workspaceId,
                sha256: producerContext.sourceSha256, status: 'available', mediaType: 'video' },
              include: { currentRightsSnapshot: true },
            }),
          ])
          const checkedAt = await producerPublishClock(transaction)
          if (!project || !version || !attached || !artifact ||
              version.editPlanSnapshot.kind !== 'edit-plan' ||
              version.editPlanSnapshot.contentHash !== producerContext.editPlanSnapshotHash ||
              !editPlanReferencesSource(version.editPlanSnapshot.contentJson, producerContext.sourceArtifactId) ||
              evaluatePerceptionSourceAnalysisRights(artifact.currentRightsSnapshot
                ? hydrateAssetRights(artifact.currentRightsSnapshot) : null,
              { workspaceId: input.operation.workspaceId,
                locale: project.locale ?? 'und' }, checkedAt).outcome !== 'allow') {
            throw new DomainError('PERSISTENCE_CONFLICT', 'Perception producer source, version or rights are unavailable')
          }
        }

        await transaction.v2PublicOperation.create({
          data: {
            id: input.operation.id,
            workspaceId: input.operation.workspaceId,
            projectId: input.operation.projectId,
            clientId: input.operation.clientId,
            actorCredentialId: audit.credentialId,
            actorEnvironment: audit.environment,
            actorAuthenticationKind: audit.authenticationKind,
            actorContextHash: audit.contextHash,
            delegatedUserId: audit.delegatedUserId,
            delegatedIdentityId: audit.delegatedIdentityId,
            workspaceRole: audit.workspaceRole,
            type: input.operation.type,
            status: input.operation.status,
            phase: input.operation.phase,
            targetType: input.operation.target.type,
            targetId: input.operation.target.id,
            progressCompleted: input.operation.progress?.completed,
            progressTotal: input.operation.progress?.total,
            progressUnit: input.operation.progress?.unit,
            cancelable: input.operation.cancelable,
            retryable: input.operation.retryable,
            attempt: input.operation.attempt,
            maxAttempts: input.operation.maxAttempts,
            idempotencyKey: input.idempotencyKey,
            requestFingerprint: input.requestFingerprint,
            traceId: input.traceId,
            createdAt: new Date(input.operation.createdAt),
            updatedAt: new Date(input.operation.updatedAt),
            ...(input.operation.result ? { resultJson: stableSerialize(input.operation.result) } : {}),
            ...(input.operation.startedAt ? { startedAt: new Date(input.operation.startedAt) } : {}),
            ...(input.operation.completedAt ? { completedAt: new Date(input.operation.completedAt) } : {}),
          },
        })
        if (renderContext) {
          await transaction.v2ArtifactRenderOperation.create({
            data: {
              operationId: input.operation.id,
              workspaceId: input.operation.workspaceId,
              artifactId: mediaTarget!.id,
              manifestId: mediaTarget!.manifestId,
              authorizationId: renderContext.authorizationId,
              inputHash: renderContext.inputHash,
            },
          })
        } else if (syntheticRenderContext) {
          await transaction.v2SyntheticProductionRenderOperation.create({
            data: {
              operationId: input.operation.id,
              workspaceId: input.operation.workspaceId,
              projectId: syntheticRenderContext.projectId,
              projectVersionId: syntheticRenderContext.projectVersionId,
              projectVersionHash: syntheticRenderContext.projectVersionHash,
              productionRunId: syntheticRenderContext.productionRunId,
              editPlanSnapshotId: syntheticRenderContext.editPlanSnapshotId,
              editPlanSnapshotHash: syntheticRenderContext.editPlanSnapshotHash,
              planHash: syntheticRenderContext.planHash,
              outputKind: syntheticRenderContext.outputKind,
              aspectRatio: syntheticRenderContext.aspectRatio,
              renderInputRef: syntheticRenderContext.renderInputRef,
              renderInputHash: syntheticRenderContext.renderInputHash,
              propsHash: syntheticRenderContext.propsHash,
              outputArtifactId: syntheticRenderContext.outputArtifactId,
              outputManifestId: syntheticRenderContext.outputManifestId,
              contextJson: stableSerialize(persistedSyntheticRenderContext!),
              contextHash: syntheticRenderContext.contextHash,
              createdAt: new Date(input.operation.createdAt),
              updatedAt: new Date(input.operation.updatedAt),
            },
          })
          const updatedRun = await transaction.v2SyntheticProductionRun.updateMany({
            where: {
              id: syntheticRenderContext.productionRunId,
              workspaceId: input.operation.workspaceId,
              projectId: syntheticRenderContext.projectId,
              status: { in: ['compiled', 'rendering'] },
            },
            data: { status: 'rendering' },
          })
          if (updatedRun.count !== 1) {
            throw new DomainError('VERSION_CONFLICT', 'Synthetic production run cannot enter rendering')
          }
        } else if (ingestContext) {
          await transaction.v2MediaIngestOperation.create({
            data: {
              operationId: input.operation.id,
              workspaceId: input.operation.workspaceId,
              uploadId: ingestContext!.uploadId,
              projectId: ingestContext!.projectId,
              sourceArtifactId: ingestContext!.sourceArtifactId,
              sourceManifestId: ingestContext!.sourceManifestId,
              originalFileName: ingestContext!.originalFileName,
            },
          })
          if (ingestUploadKind === 'video') {
            const project = await transaction.v2Project.updateMany({
              where: {
                id: ingestContext!.projectId,
                workspaceId: input.operation.workspaceId,
                status: { in: projectStatusTransitionSources('ingesting') },
              },
              data: { status: 'ingesting' },
            })
            if (project.count !== 1) {
              throw new DomainError('PROJECT_TRANSITION_REJECTED', 'Project cannot enter ingesting from its current status')
            }
          } else {
            const project = await transaction.v2Project.findFirst({
              where: {
                id: ingestContext!.projectId,
                workspaceId: input.operation.workspaceId,
                status: { notIn: ['canceled', 'archived'] },
              },
              select: { id: true },
            })
            if (!project) {
              throw new DomainError('PROJECT_TRANSITION_REJECTED', 'Supplemental media cannot be attached to a closed project')
            }
          }
        } else if (projectRenderContext || projectReuseContext) {
          const context = projectRenderContext ?? projectReuseContext!
          // Explicit renderable snapshots are immutable historical targets. Their
          // scoped source/version/plan/color bindings were checked above; admitting
          // one must not move the current project head or its workflow status.
          if (!projectRenderContext?.renderableSnapshot) {
            const nextProjectStatus = projectReuseContext ? 'reviewing-proxy' : 'rendering-proxy'
            const project = await transaction.v2Project.updateMany({
              where: {
                id: context.projectId,
                workspaceId: input.operation.workspaceId,
                currentVersionId: context.projectVersionId,
                status: { in: projectStatusTransitionSources(nextProjectStatus, { includeSame: true }) },
              },
              data: { status: nextProjectStatus },
            })
            if (project.count !== 1) {
              throw new DomainError('PROJECT_TRANSITION_REJECTED', 'Project cannot enter proxy rendering from its current version and status')
            }
          }
          await transaction.v2ProjectProxyRenderOperation.create({
            data: {
              operationId: input.operation.id,
              workspaceId: input.operation.workspaceId,
              projectId: context.projectId,
              projectVersionId: context.projectVersionId,
              editPlanSnapshotId: context.editPlanSnapshotId,
              sourceArtifactId: context.sourceArtifactId,
              sourceManifestId: context.sourceManifestId,
              colorPipelineBindingsJson: projectRenderContext
                ? stableSerialize(projectRenderContext.colorPipelineBindings)
                : reusedColorPipelineBindingsJson!,
              inputHash: context.inputHash,
              outputArtifactId: context.outputArtifactId,
              outputManifestId: context.outputManifestId,
              originalFileName: context.originalFileName,
              outputVariantId: admittedOutputVariantId!,
              ...(projectRenderContext?.renderContentHash ? { renderContentHash: projectRenderContext.renderContentHash } : {}),
              ...(projectRenderContext?.renderableSnapshot ? {
                renderablePlanHash: projectRenderContext.renderableSnapshot.planHash,
                renderablePlanId: projectRenderContext.renderableSnapshot.planId,
                renderableOrigin: projectRenderContext.renderableSnapshot.origin,
                renderableSourceId: projectRenderContext.renderableSnapshot.sourceId,
                renderableSourceHash: projectRenderContext.renderableSnapshot.sourceHash,
                renderableVariantId: projectRenderContext.renderableSnapshot.variantId,
                renderableFormat: projectRenderContext.renderableSnapshot.format,
              } : {}),
              ...(projectReuseContext ? {
                reusedFromOperationId: projectReuseContext.reusedFromOperationId,
                reuseCommandId: projectReuseContext.commandId,
                reuseImpactHash: projectReuseContext.impactHash,
                reuseBaseVersionId: projectReuseContext.baseVersionId,
              } : {}),
            },
          })

          if (projectReuseContext) {
            if (!reusedRenderMap) throw new DomainError('PERSISTENCE_CONFLICT', 'Proxy reuse lost its validated map')
            // A new scoped identity carries the SAME validated map content. This
            // is part of operation/detail/CAS/outbox admission, never a review.
            await transaction.v2RenderElementMap.create({ data: {
              id: randomUUID(), workspaceId: input.operation.workspaceId,
              projectId: context.projectId, projectVersionId: context.projectVersionId,
              proxyArtifactId: context.outputArtifactId, ...reusedRenderMap,
              createdAt: new Date(input.operation.createdAt),
            } })
          }
        } else if (finalExportContext) {
          await transaction.v2ProjectFinalExportOperation.create({
            data: {
              operationId: input.operation.id,
              workspaceId: input.operation.workspaceId,
              projectId: finalExportContext.projectId,
              projectVersionId: finalExportContext!.projectVersionId,
              projectVersionHash: finalExportContext!.projectVersionHash,
              editPlanSnapshotId: finalExportContext!.editPlanSnapshotId,
              directorRunId: finalExportContext!.directorRunId,
              ...(finalExportContext!.directorInheritance
                ? { directorInheritanceJson: stableSerialize(parseDirectorRunInheritance(finalExportContext!.directorInheritance)) }
                : {}),
              qualitySnapshotId: finalExportContext!.qualitySnapshotId,
              qualitySnapshotHash: finalExportContext!.qualitySnapshotHash,
              proxyReviewId: finalExportContext!.proxyReviewId,
              proxyReviewHash: finalExportContext!.proxyReviewHash,
              proxyArtifactId: finalExportContext!.proxyArtifactId,
              sourceArtifactId: finalExportContext!.sourceArtifactId,
              sourceManifestId: finalExportContext!.sourceManifestId,
              colorPipelineBindingsJson: stableSerialize(finalExportContext!.colorPipelineBindings),
              inputHash: finalExportContext!.inputHash,
              outputArtifactId: finalExportContext!.outputArtifactId,
              outputManifestId: finalExportContext!.outputManifestId,
              outputAspectRatio: finalExportContext!.outputSpec.aspectRatio,
              outputVariantId: admittedOutputVariantId!,
              outputWidth: finalExportContext!.outputSpec.width,
              outputHeight: finalExportContext!.outputSpec.height,
              outputFps: finalExportContext!.outputSpec.fps,
              outputCodec: finalExportContext!.outputSpec.codec,
              outputAudioCodec: finalExportContext!.outputSpec.audioCodec,
              outputContainer: finalExportContext!.outputSpec.container,
              outputQuality: finalExportContext!.outputSpec.quality,
              approvedByType: finalExportContext!.approval.actorType,
              approvedById: finalExportContext!.approval.actorId,
              approvalNote: finalExportContext!.approval.note,
              approvedAt: new Date(finalExportContext!.approval.approvedAt),
              originalFileName: finalExportContext!.originalFileName,
            },
          })
          const project = await transaction.v2Project.updateMany({
            where: {
              id: finalExportContext!.projectId,
              workspaceId: input.operation.workspaceId,
              currentVersionId: finalExportContext!.projectVersionId,
              status: { in: projectStatusTransitionPath('reviewing-proxy', 'rendering-final') },
            },
            data: { status: 'rendering-final' },
          })
          if (project.count !== 1 && !(await admitSiblingFinalExport(transaction, {
            workspaceId: input.operation.workspaceId, projectId: finalExportContext!.projectId,
            projectVersionId: finalExportContext!.projectVersionId, operationId: input.operation.id,
            outputVariantId: admittedOutputVariantId!, outputAspectRatio: finalExportContext!.outputSpec.aspectRatio,
            proxyReviewId: finalExportContext!.proxyReviewId, proxyReviewHash: finalExportContext!.proxyReviewHash }))) {
            throw new DomainError('PROJECT_TRANSITION_REJECTED', 'Project cannot enter final rendering from its current status')
          }
        } else if (perceptionContext) {
          await transaction.v2PerceptionProducerOperation.create({
            data: {
              operationId: input.operation.id,
              workspaceId: input.operation.workspaceId,
              projectId: perceptionContext.projectId,
              projectVersionId: perceptionContext.projectVersionId,
              projectVersionHash: perceptionContext.projectVersionHash,
              sourceArtifactId: perceptionContext.sourceArtifactId,
              sourceSha256: perceptionContext.sourceSha256,
              editPlanSnapshotId: perceptionContext.editPlanSnapshotId,
              editPlanSnapshotHash: perceptionContext.editPlanSnapshotHash,
              sampleIntervalFrames: perceptionContext.sampleIntervalFrames,
              requestHash: perceptionContext.requestHash,
              createdAt: new Date(input.operation.createdAt),
            },
          })
        } else if (temporalContext) {
          await transaction.v2TemporalProducerOperation.create({ data: {
            operationId: input.operation.id,
            workspaceId: input.operation.workspaceId,
            projectId: temporalContext.projectId,
            projectVersionId: temporalContext.projectVersionId,
            projectVersionHash: temporalContext.projectVersionHash,
            sourceArtifactId: temporalContext.sourceArtifactId,
            sourceSha256: temporalContext.sourceSha256,
            editPlanSnapshotId: temporalContext.editPlanSnapshotId,
            editPlanSnapshotHash: temporalContext.editPlanSnapshotHash,
            requestHash: temporalContext.requestHash,
            createdAt: new Date(input.operation.createdAt),
          } })
        } else if (faceContext) {
          await transaction.v2FaceProducerOperation.create({ data: {
            operationId: input.operation.id,
            workspaceId: input.operation.workspaceId,
            projectId: faceContext.projectId,
            projectVersionId: faceContext.projectVersionId,
            projectVersionHash: faceContext.projectVersionHash,
            sourceArtifactId: faceContext.sourceArtifactId,
            sourceSha256: faceContext.sourceSha256,
            editPlanSnapshotId: faceContext.editPlanSnapshotId,
            editPlanSnapshotHash: faceContext.editPlanSnapshotHash,
            sampleIntervalFrames: faceContext.sampleIntervalFrames,
            requestHash: faceContext.requestHash,
            detectorProfile: faceContext.detectorProfile ?? 'yunet-v5-diagnostic',
            windowStartTimelineFrame: faceContext.window?.startTimelineFrame ?? null,
            windowEndTimelineFrame: faceContext.window?.endTimelineFrame ?? null,
            windowStartSourceFrame: faceContext.sourceWindow?.startSourceFrame ?? null,
            windowEndSourceFrame: faceContext.sourceWindow?.endSourceFrame ?? null,
            createdAt: new Date(input.operation.createdAt),
          } })
        } else {
          await transaction.v2ProjectDirectorOperation.create({
            data: {
              operationId: input.operation.id,
              workspaceId: input.operation.workspaceId,
              projectId: directorContext!.projectId,
              baseVersionId: directorContext!.baseVersionId,
              baseHash: directorContext!.baseHash,
              resultVersionId: directorContext!.resultVersionId,
              baseObjective: directorContext!.baseObjective,
              objective: directorContext!.objective,
              objectiveVersion: directorContext!.objectiveVersion,
              rubricRef: directorContext!.rubricRef,
              supersedesRunId: directorContext!.supersedesRunId,
              desiredActionJson: directorContext!.desiredAction
                ? stableSerialize(directorContext!.desiredAction)
                : undefined,
              delegatedUserId: directorContext!.delegatedUserId,
              reason: directorContext!.reason,
              createdAt: new Date(input.operation.createdAt),
            },
          })
        }
        const created = await transaction.v2PublicOperation.findUnique({
          where: { id: input.operation.id },
          include: OPERATION_INCLUDE,
        })
        if (!created) {
          throw new DomainError('PERSISTENCE_CONFLICT', 'PublicOperation was not persisted')
        }
        const record = hydratePublicOperationRecord(created)
        await persistOperationStatusEvents(
          transaction,
          undefined,
          record.operation,
          this.createEventId,
        )
        if (projectReuseContext) {
          if (!revalidateInlineReuseContext) throw new DomainError('PERSISTENCE_CONFLICT', 'Inline reuse context fence is absent')
          await revalidateInlineReuseContext()
          await assertInlineProxySourceAuthority(transaction, { workspaceId: input.operation.workspaceId, ...projectReuseContext,
            ...(admittedOutputVariantId !== undefined ? { variantId: admittedOutputVariantId } : {}) })
        }
        return { ...record, replayed: false }
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    } catch (error) {
      if (isSerializationConflict(error)) {
        if (await pauseBeforeLostRaceRetry(serializationAttempt)) {
          return this.createOrReplay(input, serializationAttempt + 1)
        }
        throw new DomainError(
          'PERSISTENCE_CONFLICT',
          'PublicOperation creation conflicted with another transaction',
        )
      }
      if (isUniqueConstraintError(error)) {
        const replay = await this.findReplay({
          workspaceId: input.operation.workspaceId,
          clientId: input.operation.clientId,
          actorContextHash: audit.contextHash,
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: input.requestFingerprint,
        })
        if (replay) return replay
        const proxyContext = projectRenderContext ?? projectReuseContext
        if (proxyContext) {
          const admitted = await this.client.v2ProjectProxyRenderOperation.findFirst({
            where: { workspaceId: input.operation.workspaceId, projectId: proxyContext.projectId,
              projectVersionId: proxyContext.projectVersionId, inputHash: proxyContext.inputHash },
            select: { operationId: true },
          })
          if (admitted) throw new DomainError('PERSISTENCE_CONFLICT', 'This immutable proxy input is already admitted; use its original idempotency key or retry the existing operation')
        }
      }
      throw error
    }
  }

  async claimNext(input: {
    leaseOwner: string
    now: string
    leaseUntil: string
    workspaceId?: string
    operationId?: string
    type?: PublicOperation['type']
  }): Promise<ClaimedPublicOperationRecord | null> {
    if (!ID_PATTERN.test(input.leaseOwner)) {
      throw new DomainError('INVALID_PUBLIC_OPERATION', 'Worker lease owner is invalid')
    }
    const now = parseCommandDate(input.now, 'now')
    const leaseUntil = parseCommandDate(input.leaseUntil, 'leaseUntil')
    if (leaseUntil.getTime() <= now.getTime()) {
      throw new DomainError('INVALID_PUBLIC_OPERATION', 'Worker lease must expire after now')
    }

    return this.client.$transaction(async (transaction) => {
      const candidates = await transaction.v2PublicOperation.findMany({
        where: {
          ...(input.operationId ? { id: input.operationId } : {}),
          ...(input.type ? { type: input.type } : {}),
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          OR: [
            { status: 'queued', leaseOwner: null },
            {
              status: 'retrying',
              leaseOwner: null,
              nextAttemptAt: { lte: now },
            },
            { status: 'running', leaseExpiresAt: { lte: now } },
          ],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 32,
        include: OPERATION_INCLUDE,
      })
      for (const candidate of candidates) {
        const current = hydratePublicOperationRecord(candidate).operation
        if (candidate.attempt >= candidate.maxAttempts) {
          if (candidate.status === 'running') {
            const exhausted = await transaction.v2PublicOperation.updateMany({
              where: {
                id: candidate.id,
                status: 'running',
                phase: candidate.phase,
                attempt: candidate.attempt,
                updatedAt: candidate.updatedAt,
                leaseOwner: candidate.leaseOwner,
                leaseExpiresAt: { lte: now },
              },
              data: {
                status: 'failed',
                phase: 'failed',
                cancelable: false,
                retryable: false,
                resultJson: null,
                errorCode: 'worker_lease_expired',
                errorMessage: 'Operation exhausted its available attempts',
                errorRetryable: false,
                completedAt: now,
                nextAttemptAt: null,
                deadLetteredAt: now,
                updatedAt: now,
                leaseOwner: null,
                leaseExpiresAt: null,
                heartbeatAt: null,
              },
            })
            if (exhausted.count === 1) {
              await transitionCurrentProxyProject(transaction, candidate, ['rendering-proxy'], 'failed')
              const failed = await transaction.v2PublicOperation.findUnique({
                where: { id: candidate.id },
                include: OPERATION_INCLUDE,
              })
              if (!failed) {
                throw new DomainError(
                  'PERSISTENCE_CONFLICT',
                  'Exhausted PublicOperation disappeared',
                )
              }
              await persistOperationStatusEvents(
                transaction,
                current.status,
                hydratePublicOperationRecord(failed).operation,
                this.createEventId,
              )
            }
          }
          continue
        }
        const claimed = startPublicOperationAttempt(current, now.toISOString())
        const updated = await transaction.v2PublicOperation.updateMany({
          where: {
            id: candidate.id,
            status: candidate.status,
            phase: candidate.phase,
            attempt: candidate.attempt,
            updatedAt: candidate.updatedAt,
            ...(candidate.status === 'running'
              ? {
                  leaseOwner: candidate.leaseOwner,
                  leaseExpiresAt: { lte: now },
                }
              : { leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null }),
          },
          data: {
            status: claimed.status,
            phase: claimed.phase,
            progressCompleted: claimed.progress?.completed,
            progressTotal: claimed.progress?.total,
            progressUnit: claimed.progress?.unit,
            cancelable: claimed.cancelable,
            retryable: claimed.retryable,
            attempt: claimed.attempt,
            resultJson: null,
            errorCode: null,
            errorMessage: null,
            errorRetryable: null,
            startedAt: new Date(claimed.startedAt as string),
            completedAt: null,
            nextAttemptAt: null,
            deadLetteredAt: null,
            updatedAt: now,
            leaseOwner: input.leaseOwner,
            leaseExpiresAt: leaseUntil,
            heartbeatAt: now,
          },
        })
        if (updated.count !== 1) continue
        const stored = await transaction.v2PublicOperation.findUnique({
          where: { id: candidate.id },
          include: OPERATION_INCLUDE,
        })
        if (!stored) {
          throw new DomainError('PERSISTENCE_CONFLICT', 'Claimed PublicOperation disappeared')
        }
        const result = hydrateClaim(stored)
        await persistOperationStatusEvents(
          transaction,
          current.status,
          result.operation,
          this.createEventId,
        )
        return result
      }
      return null
    })
  }

  async heartbeat(input: PublicOperationLeaseCommand & {
    leaseUntil: string
  }): Promise<boolean> {
    const now = parseCommandDate(input.now, 'now')
    const leaseUntil = parseCommandDate(input.leaseUntil, 'leaseUntil')
    if (!ID_PATTERN.test(input.leaseOwner) || leaseUntil.getTime() <= now.getTime()) {
      throw new DomainError('INVALID_PUBLIC_OPERATION', 'Heartbeat lease input is invalid')
    }
    const holds = {
      id: input.operationId,
      status: 'running',
      leaseOwner: input.leaseOwner,
      attempt: input.attempt,
      leaseExpiresAt: { gt: now },
      heartbeatAt: { lte: now },
      updatedAt: { lte: now },
    } as const
    // The row is locked for the whole of the owner's persistence transaction (the Version, the State and the receipt it writes are
    // megabytes): a heartbeat that waited for that lock waited seconds and then lost the race, failing an operation that was
    // persisting. The renewal takes the row only if nobody holds it (SKIP LOCKED); when somebody does, the lease is read without a
    // lock and, if it is still ours and unexpired, the heartbeat is answered as alive - the holder is the owner's own persistence
    // (which fences on the lease itself when it commits) or a transition that will show on the next beat.
    const renewed = await this.client.$executeRaw`UPDATE public_operations SET "heartbeatAt" = ${now}, "leaseExpiresAt" = ${leaseUntil}, "updatedAt" = ${now}
      WHERE id IN (SELECT id FROM public_operations WHERE id = ${input.operationId} AND status = 'running' AND "leaseOwner" = ${input.leaseOwner}
        AND attempt = ${input.attempt} AND "leaseExpiresAt" > ${now} AND "heartbeatAt" <= ${now} AND "updatedAt" <= ${now} FOR UPDATE SKIP LOCKED)`
    if (renewed === 1) return true
    return (await this.client.v2PublicOperation.count({ where: holds })) === 1
  }

  private async transitionRunning(
    input: PublicOperationLeaseCommand,
    transition: (operation: PublicOperation) => Readonly<PublicOperation>,
    requiresCheckpoint = false,
  ): Promise<PublicOperationRecord | null> {
    return this.client.$transaction((transaction) => this.transitionRunningInTransaction(
      transaction, input, transition, requiresCheckpoint,
    ))
  }

  private async transitionRunningInTransaction(
    transaction: Prisma.TransactionClient,
    input: PublicOperationLeaseCommand,
    transition: (operation: PublicOperation) => Readonly<PublicOperation>,
    requiresCheckpoint = false,
  ): Promise<PublicOperationRecord | null> {
    const now = parseCommandDate(input.now, 'now')
    if (!ID_PATTERN.test(input.leaseOwner)) {
      throw new DomainError('INVALID_PUBLIC_OPERATION', 'Worker lease owner is invalid')
    }
      const stored = await transaction.v2PublicOperation.findUnique({
        where: { id: input.operationId },
        include: OPERATION_INCLUDE,
      })
      if (!stored) return null
      const record = hydratePublicOperationRecord(stored)
      if (
        stored.status !== 'running' ||
        stored.leaseOwner !== input.leaseOwner ||
        stored.attempt !== input.attempt ||
        stored.leaseExpiresAt === null ||
        stored.leaseExpiresAt.getTime() <= now.getTime()
      ) {
        return null
      }
      if (
        requiresCheckpoint &&
        requiresArtifactRenderCheckpoint(stored.type as PublicOperation['type']) &&
        (!stored.artifactRender || !hasCompleteCheckpoint(stored.artifactRender))
      ) {
        throw new DomainError(
          'PERSISTENCE_CONFLICT',
          'Render operation cannot succeed before its output checkpoint',
        )
      }
      const next = transition(record.operation)
      const updated = await transaction.v2PublicOperation.updateMany({
        where: {
          id: input.operationId,
          status: 'running',
          phase: stored.phase,
          updatedAt: stored.updatedAt,
          leaseOwner: input.leaseOwner,
          attempt: input.attempt,
          leaseExpiresAt: { gt: now },
        },
        data: {
          status: next.status,
          phase: next.phase,
          progressCompleted: next.progress?.completed,
          progressTotal: next.progress?.total,
          progressUnit: next.progress?.unit,
          cancelable: next.cancelable,
          retryable: next.retryable,
          resultJson: next.result ? JSON.stringify(next.result) : null,
          errorCode: next.error?.code ?? null,
          errorMessage: next.error?.message ?? null,
          errorRetryable: next.error?.retryable ?? null,
          completedAt: next.completedAt ? new Date(next.completedAt) : null,
          nextAttemptAt: next.nextAttemptAt ? new Date(next.nextAttemptAt) : null,
          deadLetteredAt: next.deadLetteredAt ? new Date(next.deadLetteredAt) : null,
          updatedAt: now,
          ...(next.status === 'running'
            ? {}
            : { leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null }),
        },
      })
      if (updated.count !== 1) return null
      if (next.type === 'project-proxy-render' && next.status === 'failed' && stored.projectProxyRender) {
        // The operation fence and project CAS share one transaction. A task for
        // an older version cannot replace a newer review or terminal state.
        await transitionCurrentProxyProject(transaction, stored, ['rendering-proxy'], 'failed')
      }
      const persisted = await transaction.v2PublicOperation.findUnique({
        where: { id: input.operationId },
        include: OPERATION_INCLUDE,
      })
      if (!persisted) return null
      const result = hydratePublicOperationRecord(persisted)
      await persistPublicEvents(transaction, createPublicOperationProgressEvents({
        previous: record.operation,
        operation: result.operation,
        createEventId: this.createEventId,
      }))
      await persistOperationStatusEvents(
        transaction,
        record.operation.status,
        result.operation,
        this.createEventId,
      )
      return result
  }

  /** Complete a proxy render inside the caller's attachment transaction. */
  succeedProxyInTransaction(
    transaction: Prisma.TransactionClient,
    input: PublicOperationLeaseCommand,
  ): Promise<PublicOperationRecord | null> {
    return this.transitionRunningInTransaction(
      transaction, input, (operation) => succeedPublicOperation(operation, input.now), true,
    )
  }

  async advancePhase(input: PublicOperationLeaseCommand & {
    phase: PublicOperationRunningPhase
  }): Promise<boolean> {
    const record = await this.transitionRunning(input, (operation) =>
      advancePublicOperationPhase(operation, input.phase, input.now),
    )
    return record !== null
  }

  wait(input: PublicOperationLeaseCommand): Promise<PublicOperationRecord | null> {
    return this.transitionRunning(input, (operation) =>
      waitPublicOperation(operation, input.now),
    )
  }

  async resumeWaiting(
    input: ResumeWaitingPublicOperationCommand,
  ): Promise<ClaimedPublicOperationRecord | null> {
    const now = parseCommandDate(input.now, 'now')
    const leaseUntil = parseCommandDate(input.leaseUntil, 'leaseUntil')
    if (!ID_PATTERN.test(input.leaseOwner) || leaseUntil.getTime() <= now.getTime()) {
      throw new DomainError(
        'INVALID_PUBLIC_OPERATION',
        'Waiting operation resume lease input is invalid',
      )
    }
    return this.client.$transaction(async (transaction) => {
      const stored = await transaction.v2PublicOperation.findFirst({
        where: { id: input.operationId, workspaceId: input.workspaceId },
        include: OPERATION_INCLUDE,
      })
      if (!stored) return null
      const record = hydratePublicOperationRecord(stored)
      if (
        stored.status !== 'waiting' ||
        stored.phase !== 'waiting' ||
        stored.attempt !== input.attempt
      ) {
        return null
      }
      const resumed = resumeWaitingPublicOperation(
        record.operation,
        input.phase,
        input.now,
      )
      const updated = await transaction.v2PublicOperation.updateMany({
        where: {
          id: input.operationId,
          workspaceId: input.workspaceId,
          status: 'waiting',
          phase: 'waiting',
          attempt: input.attempt,
          updatedAt: stored.updatedAt,
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        },
        data: {
          status: resumed.status,
          phase: resumed.phase,
          progressCompleted: resumed.progress?.completed,
          progressTotal: resumed.progress?.total,
          progressUnit: resumed.progress?.unit,
          cancelable: resumed.cancelable,
          retryable: resumed.retryable,
          updatedAt: now,
          leaseOwner: input.leaseOwner,
          leaseExpiresAt: leaseUntil,
          heartbeatAt: now,
        },
      })
      if (updated.count !== 1) return null
      const persisted = await transaction.v2PublicOperation.findUnique({
        where: { id: input.operationId },
        include: OPERATION_INCLUDE,
      })
      if (!persisted) return null
      const result = hydrateClaim(persisted)
      await persistOperationStatusEvents(
        transaction,
        record.operation.status,
        result.operation,
        this.createEventId,
      )
      return result
    })
  }

  succeed(input: PublicOperationLeaseCommand): Promise<PublicOperationRecord | null> {
    return this.transitionRunning(
      input,
      (operation) => succeedPublicOperation(operation, input.now),
      true,
    )
  }

  failOrRetry(input: PublicOperationLeaseCommand & {
    error: PublicOperationError
    nextAttemptAt?: string
  }): Promise<PublicOperationRecord | null> {
    return this.transitionRunning(input, (operation) =>
      retryOrFailPublicOperation(operation, input.error, input.now, input.nextAttemptAt),
    )
  }
}
