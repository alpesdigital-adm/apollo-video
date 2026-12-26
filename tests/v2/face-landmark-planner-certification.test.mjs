import assert from 'node:assert/strict'
import test from 'node:test'

import { createCaptionProjection } from '../../src/v2/domain/caption-canvas-projection.ts'
import { collectFaceLandmarkSourceStream } from '../../src/v2/domain/face-landmark-evidence.ts'
import { collectFaceSourceEvidenceStream } from '../../src/v2/domain/face-source-evidence-stream.ts'
import {
  certifyFinalCaptions, FINAL_CAPTION_ANCHOR_POLICY, FINAL_CAPTION_CERTIFICATION_POLICY, FINAL_CAPTION_CERTIFICATION_POLICY_SHA256,
} from '../../src/v2/domain/final-caption-certification.ts'
import { createRenderPlacementPlan, validateRenderPlacementPlan } from '../../src/v2/domain/render-placement-plan.ts'
import { landmarkExpectation, refusedFace, sealedLandmarkEnvelope } from './helpers/face-landmark-envelope.mjs'
import { sealedSourceWindow, sourceExpectation } from './helpers/face-source-envelope-v3.mjs'

/**
 * W70: the planner and the final certification with landmark zones. A LARGE face (the box runs from 2% to 95% of the height) leaves no
 * band outside it on a 16:9 canvas, so box-only evidence suppresses the cue; the landmark zones free the band over the forehead. The
 * capability is a policy flag: without it nothing changes, and with it the certification demands the landmark pixel veto.
 */
const FPS = 30
const DURATION = 300
const SOURCE = Object.freeze({ artifactId: 'source-1', width: 1280, height: 720 })
const CANVAS = Object.freeze({ width: 960, height: 540 })
const BIG = [0.9, 0.30, 0.02, 0.70, 0.95]
const clip = { id: 'clip-1', sourceArtifactId: 'source-1', timelineInFrame: 0, timelineOutFrame: DURATION, sourceInFrame: 0, sourceOutFrame: DURATION, rate: 1 }
const CUES = [{ id: 'cue-a', startFrame: 20, endFrame: 60 }]
const LANDMARK_POLICY = Object.freeze({ ...FINAL_CAPTION_ANCHOR_POLICY, faceLandmarkClearance: 'landmark-zones' })
const faceStream = collectFaceSourceEvidenceStream([sealedSourceWindow({ start: 0, end: DURATION, rowsAt: () => [BIG] })], sourceExpectation({ sourceDurationFrames: DURATION }))
const landmarksOf = (options) => collectFaceLandmarkSourceStream([sealedLandmarkEnvelope(faceStream, options)], faceStream, landmarkExpectation())
const LANDMARKS = landmarksOf()

function plan({ policy = FINAL_CAPTION_ANCHOR_POLICY, landmarks = LANDMARKS } = {}) {
  const projection = createCaptionProjection({ layout: { canvas: CANVAS }, sources: [SOURCE], clips: [clip] })
  return createRenderPlacementPlan({
    format: '16:9', canvas: CANVAS, durationFrames: DURATION, subtitlePresetId: 'kinetic', elements: [],
    subtitleAnchor: { fps: FPS, cues: CUES, policy, faceClearance: { projection, evidence: [{ sourceArtifactId: 'source-1', stream: faceStream, ...(landmarks ? { landmarks } : {}) }] } },
  })
}
const decisionOf = (placement) => placement.subtitleAnchorPlan.decisions[0]
const ran = (landmarkVetoRan) => ({ measurement: 'completed', issues: [], ...(landmarkVetoRan === undefined ? {} : { landmarkVetoRan }) })

test('without the policy flag a face that fills the frame suppresses the cue, whatever landmarks exist: nothing changes', () => {
  const placement = plan()
  assert.equal(decisionOf(placement).suppressed, true)
  assert.equal(decisionOf(placement).anchor, null)
  assert.equal(plan({ landmarks: null }).subtitleAnchorPlan.anchorPlanHash, placement.subtitleAnchorPlan.anchorPlanHash, 'landmarks the policy does not use are not part of the plan')
})

test('with the flag the band over the forehead is certified, by a landmark record that names the evidence it rests on', () => {
  const placement = plan({ policy: LANDMARK_POLICY })
  const decision = decisionOf(placement)
  assert.equal(decision.suppressed, false)
  assert.equal(decision.anchor, 'top')
  const evaluations = decision.bandAssessments.top.face.evaluations
  assert.deepEqual(evaluations.map((entry) => [entry.kind, entry.state]), [['landmark-face-clearance', 'free-certified']])
  assert.match(evaluations[0].clearanceHash, /^[a-f0-9]{64}$/)
  assert.notEqual(placement.subtitleAnchorPlan.anchorPlanHash, plan().subtitleAnchorPlan.anchorPlanHash)
  assert.doesNotThrow(() => validateRenderPlacementPlan(placement), 'the validator re-derives the same plan')
})

test('landmarks that are missing, refused or untrusted leave the cue suppressed: fail-closed', () => {
  assert.equal(decisionOf(plan({ policy: LANDMARK_POLICY, landmarks: null })).suppressed, true)
  const refused = landmarksOf({ faceFor: (box) => refusedFace(box, 'CROP_UNAVAILABLE') })
  assert.equal(decisionOf(plan({ policy: LANDMARK_POLICY, landmarks: refused })).suppressed, true)
  const untrusted = collectFaceLandmarkSourceStream([sealedLandmarkEnvelope(faceStream)], faceStream, { workspaceId: 'workspace-1' })
  assert.equal(untrusted.untrusted.length, 1)
  assert.equal(decisionOf(plan({ policy: LANDMARK_POLICY, landmarks: untrusted })).suppressed, true)
})

test('the validator refuses a plan whose landmark-certified record was altered or whose policy does not allow it', () => {
  const placement = plan({ policy: LANDMARK_POLICY })
  const mutate = (change) => { const copy = structuredClone(placement); change(copy.subtitleAnchorPlan); return copy }
  const withoutFlag = mutate((anchorPlan) => { anchorPlan.policy = { ...anchorPlan.policy }; delete anchorPlan.policy.faceLandmarkClearance })
  assert.throws(() => validateRenderPlacementPlan(withoutFlag), { code: 'INVALID_RENDER_INPUT' })
  const forged = mutate((anchorPlan) => { anchorPlan.decisions[0].bandAssessments.top.face.evaluations[0].clearanceHash = 'f'.repeat(64) })
  assert.throws(() => validateRenderPlacementPlan(forged), { code: 'INVALID_RENDER_INPUT' })
})

test('certification: the cue burned by landmark zones is admissible only when the pixel critic ran its landmark veto', () => {
  const placement = plan({ policy: LANDMARK_POLICY })
  const certified = certifyFinalCaptions({ plan: placement, pixelCheck: ran(true) })
  assert.equal(certified.admissible, true, JSON.stringify(certified.failures))
  assert.deepEqual(certified.receipt.burned.map((entry) => [entry.cueId, entry.anchor, entry.certification]), [['cue-a', 'top', 'landmark-face-clearance']])
  assert.match(certified.receipt.burned[0].clearanceHashes[0], /^[a-f0-9]{64}$/)
  for (const pixelCheck of [ran(false), ran(undefined)]) {
    const result = certifyFinalCaptions({ plan: placement, pixelCheck })
    assert.equal(result.admissible, false)
    assert.match(result.failures.join('\n'), /landmark veto/)
  }
  // a hard overlap seen by the veto in the delivered pixels refuses it like any other overlap
  const overlap = certifyFinalCaptions({ plan: placement, pixelCheck: { measurement: 'completed', landmarkVetoRan: true, issues: [{ code: 'SUBTITLE_FACE_OVERLAP_IN_PIXELS', severity: 'hard', cueId: 'cue-a',
    evidenceRange: { startFrame: 30, endFrame: 31 }, elementIds: ['subtitle:cue-a'], evidenceIds: [], message: 'x' }] } })
  assert.equal(overlap.admissible, false)
})

test('certification: a plan made under the flag is not certifiable by a final policy that does not know the flag, and the final policy is untouched', () => {
  assert.deepEqual({ ...FINAL_CAPTION_ANCHOR_POLICY }, { onNoSafeRegion: 'omit-and-list', faceMarginFallback: 'observed-box' })
  assert.deepEqual({ ...FINAL_CAPTION_CERTIFICATION_POLICY.anchorPolicy }, { ...FINAL_CAPTION_ANCHOR_POLICY })
  assert.match(FINAL_CAPTION_CERTIFICATION_POLICY_SHA256, /^[a-f0-9]{64}$/)
  const placement = plan({ policy: LANDMARK_POLICY })
  const copy = structuredClone(placement)
  delete copy.subtitleAnchorPlan.policy.faceLandmarkClearance
  const result = certifyFinalCaptions({ plan: copy, pixelCheck: ran(true) })
  assert.equal(result.admissible, false)
})
