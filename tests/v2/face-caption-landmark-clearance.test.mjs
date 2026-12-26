import assert from 'node:assert/strict'
import test from 'node:test'

import { createCaptionProjection } from '../../src/v2/domain/caption-canvas-projection.ts'
import { evaluateBandFaceClearance } from '../../src/v2/domain/caption-face-clearance.ts'
import { evaluateFaceCaptionClearance } from '../../src/v2/domain/face-caption-clearance.ts'
import { collectFaceLandmarkSourceStream, landmarkStreamForClearance } from '../../src/v2/domain/face-landmark-evidence.ts'
import { collectFaceSourceEvidenceStream, sourceStreamForClearance } from '../../src/v2/domain/face-source-evidence-stream.ts'
import { FRONTAL_POINTS, landmarkExpectation, observedFace, refusedFace, sealedLandmarkEnvelope } from './helpers/face-landmark-envelope.mjs'
import { sealedSourceWindow, sourceExpectation } from './helpers/face-source-envelope-v3.mjs'

/**
 * W70: inside a face box a caption band is certified only over what the regressor placed no eye, nose or mouth on, for the very
 * sample the detector saw, and never when the landmark is missing. The geometry below is a LARGE face (the box fills 90% of the
 * height) on a canvas where the picture fills the frame, so no band is outside the box.
 */
const SOURCE = Object.freeze({ artifactId: 'source-1', width: 1280, height: 720 })
const CANVAS = Object.freeze({ width: 960, height: 540 })
const BIG = [0.9, 0.30, 0.05, 0.70, 0.95]
const CUE = Object.freeze({ startFrame: 100, endFrame: 130 })
const clip = { id: 'clip-1', sourceArtifactId: 'source-1', timelineInFrame: 0, timelineOutFrame: 300, sourceInFrame: 0, sourceOutFrame: 300, rate: 1 }
const projection = createCaptionProjection({ layout: { canvas: CANVAS }, sources: [SOURCE], clips: [clip] })
const detector = (rowsAt = () => [BIG]) => collectFaceSourceEvidenceStream([sealedSourceWindow({ start: 0, end: 300, rowsAt })], sourceExpectation())
const landmarksOf = (faceStream, options) => collectFaceLandmarkSourceStream([sealedLandmarkEnvelope(faceStream, options)], faceStream, landmarkExpectation())

const FACE_STREAM = detector()
const LANDMARKS = landmarksOf(FACE_STREAM)
// the zone of FRONTAL_POINTS in this box is x .34-.66, y .194-.894 (see face-landmarks.test.mjs)
const FOREHEAD = Object.freeze({ x: 0.07, y: 0.06, width: 0.86, height: 0.10 })
const EYES = Object.freeze({ x: 0.07, y: 0.30, width: 0.86, height: 0.10 })
const NOSE = Object.freeze({ x: 0.07, y: 0.50, width: 0.86, height: 0.10 })
const MOUTH = Object.freeze({ x: 0.07, y: 0.70, width: 0.86, height: 0.10 })
// the projection widens every band by a few pixels on purpose, so the chin band keeps a visible gap below the zone (bottom .894)
const CHIN = Object.freeze({ x: 0.07, y: 0.92, width: 0.86, height: 0.03 })
const evaluate = (band, { faceStream = FACE_STREAM, landmarks = LANDMARKS, allowLandmark = true, allowObserved = true, absent = false } = {}) => evaluateBandFaceClearance({
  projection, evidence: [{ sourceArtifactId: 'source-1', stream: faceStream, ...(absent ? {} : { landmarks }) }],
  band, window: CUE, allowObservedFaceClearance: allowObserved, allowLandmarkFaceClearance: allowLandmark,
})

test('a band over the chin or the forehead is certified inside a large face box, but never over the eyes, the nose or the mouth', () => {
  for (const [name, band] of [['forehead', FOREHEAD], ['chin', CHIN]]) {
    const result = evaluate(band)
    assert.equal(result.state, 'free-certified', name)
    assert.deepEqual(result.evaluations.map((entry) => [entry.kind, entry.state]), [['landmark-face-clearance', 'free-certified']], name)
    assert.match(result.evaluations[0].clearanceHash, /^[a-f0-9]{64}$/)
  }
  for (const [name, band] of [['eyes', EYES], ['nose', NOSE], ['mouth', MOUTH]]) {
    const result = evaluate(band)
    assert.equal(result.state, 'occupied', name)
    assert.equal(result.evaluations[0].kind, 'face-clearance', `${name}: an occupied answer keeps the box-only record`)
  }
})

test('without the policy flag, or without landmarks, or with landmarks that are null, the box-only answer stands: occupied', () => {
  assert.equal(evaluate(CHIN, { allowLandmark: false }).state, 'occupied')
  assert.equal(evaluate(CHIN, { absent: true }).state, 'occupied')
  assert.equal(evaluate(CHIN, { landmarks: null }).state, 'occupied')
  const empty = collectFaceLandmarkSourceStream([], FACE_STREAM, landmarkExpectation())
  assert.equal(evaluate(CHIN, { landmarks: empty }).state, 'occupied', 'a stream with no sample says nothing about this face')
  // untrusted landmark evidence is the same as none
  const untrusted = collectFaceLandmarkSourceStream([sealedLandmarkEnvelope(FACE_STREAM)], FACE_STREAM, { workspaceId: 'workspace-1' })
  assert.equal(untrusted.untrusted.length, 1)
  assert.equal(evaluate(CHIN, { landmarks: untrusted }).state, 'occupied')
})

test('a single sample of the cue without a landmark for its face keeps the whole band occupied (fail-closed per sample)', () => {
  const missingOne = landmarksOf(FACE_STREAM, { faceFor: (box, sample) => (sample.sourceFrame === 115 ? refusedFace(box, 'CROP_UNAVAILABLE') : observedFace(box)) })
  assert.equal(evaluate(CHIN, { landmarks: missingOne }).state, 'occupied')
  // ... and a refusal OUTSIDE the cue does not matter
  const missingElsewhere = landmarksOf(FACE_STREAM, { faceFor: (box, sample) => (sample.sourceFrame === 200 ? refusedFace(box, 'CROP_UNAVAILABLE') : observedFace(box)) })
  assert.equal(evaluate(CHIN, { landmarks: missingElsewhere }).state, 'free-certified')
})

test('a landmark never relaxes doubtful evidence: an unreadable detector frame is never certified, and the landmark geometry itself answers unknown', () => {
  const holed = detector((frame) => (frame === 115 ? 'unknown' : [BIG]))
  const result = evaluate(CHIN, { faceStream: holed, landmarks: landmarksOf(holed) })
  assert.notEqual(result.state, 'free-certified')
  assert.equal(result.evaluations[0].kind, 'face-clearance', 'no landmark record is written for an answer that was not certified by landmarks')
  const direct = evaluateFaceCaptionClearance({ stream: sourceStreamForClearance(holed), cue: CUE, geometry: 'landmark-zones', landmarks: landmarkStreamForClearance(landmarksOf(holed)),
    area: [{ startFrame: 100, endFrame: 130, bounds: { x: 0.07, y: 0.97, width: 0.86, height: 0.02 } }] })
  assert.equal(direct.state, 'unknown')
  assert.ok(direct.reasons.includes('SAMPLE_UNKNOWN'))
})

test('a face the box-only margin already clears keeps its box-only record: landmarks are the last resort, not a replacement', () => {
  const far = detector(() => [[0.9, 0.02, 0.02, 0.06, 0.08]])
  const result = evaluate(MOUTH, { faceStream: far, landmarks: landmarksOf(far) })
  assert.equal(result.state, 'free-certified')
  assert.equal(result.evaluations[0].kind, 'face-clearance')
})

test('the answer depends on the landmark evidence: a different stream is a different clearance hash', () => {
  const lower = landmarksOf(FACE_STREAM, { faceFor: (box) => observedFace(box, FRONTAL_POINTS.map(([x, y]) => [x, Math.min(1, y + 0.01)])) })
  const a = evaluate(CHIN), b = evaluate(CHIN, { landmarks: lower })
  assert.equal(a.state, 'free-certified'); assert.equal(b.state, 'free-certified')
  assert.notEqual(a.evaluations[0].clearanceHash, b.evaluations[0].clearanceHash)
  assert.equal(evaluate(CHIN).evaluations[0].clearanceHash, a.evaluations[0].clearanceHash, 'deterministic')
})

test('the zone moves with the landmarks: the same band is free for a face with a low mouth and occupied for a high one', () => {
  const lowMouth = landmarksOf(FACE_STREAM, { faceFor: (box) => observedFace(box, [[0.30, 0.30], [0.70, 0.30], [0.50, 0.45], [0.35, 0.60], [0.65, 0.60]]) })
  const highMouth = landmarksOf(FACE_STREAM, { faceFor: (box) => observedFace(box, [[0.30, 0.40], [0.70, 0.40], [0.50, 0.65], [0.35, 0.95], [0.65, 0.95]]) })
  assert.equal(evaluate(MOUTH, { landmarks: lowMouth }).state, 'occupied', 'mouth at 0.60 of the crop = 0.59 of the frame, zone to ~0.73')
  const bandBelow = { x: 0.07, y: 0.80, width: 0.86, height: 0.05 }
  assert.equal(evaluate(bandBelow, { landmarks: lowMouth }).state, 'free-certified')
  assert.equal(evaluate(bandBelow, { landmarks: highMouth }).state, 'occupied')
})

test('direct clearance: the occupant names the zone, or says there was no landmark; the old modes carry no landmark field', () => {
  const stream = sourceStreamForClearance(FACE_STREAM)
  const area = (bounds) => [{ startFrame: 100, endFrame: 130, bounds }]
  const base = { stream, cue: CUE }
  const eyes = evaluateFaceCaptionClearance({ ...base, area: area(EYES), geometry: 'landmark-zones', landmarks: landmarkStreamForClearance(LANDMARKS) })
  assert.equal(eyes.state, 'occupied'); assert.ok(eyes.reasons.includes('LANDMARK_ZONE_OVERLAPS_AREA'))
  assert.equal(eyes.geometry, 'landmark-zones'); assert.equal(eyes.landmarkStreamHash, LANDMARKS.streamHash)
  assert.equal(eyes.occupants.length > 0, true)
  assert.equal(eyes.occupants[0].zoneXYXY.length, 4)
  const missing = evaluateFaceCaptionClearance({ ...base, area: area(CHIN), geometry: 'landmark-zones', landmarks: null })
  assert.equal(missing.state, 'occupied'); assert.ok(missing.reasons.includes('LANDMARK_EVIDENCE_MISSING'))
  assert.equal(missing.occupants[0].zoneXYXY, null); assert.equal(missing.landmarkStreamHash, 'none')
  for (const geometry of [undefined, 'observed-box']) {
    const old = evaluateFaceCaptionClearance({ ...base, area: area(CHIN), ...(geometry ? { geometry } : {}) })
    assert.equal('landmarkStreamHash' in old, false, String(geometry))
    assert.equal(old.geometry, geometry)
  }
})

test('an area wholly outside the face box needs no landmark at all, and a landmark zone of another frame is not borrowed', () => {
  const outsideBox = { x: 0.75, y: 0.30, width: 0.2, height: 0.2 }
  const free = evaluateFaceCaptionClearance({ stream: sourceStreamForClearance(FACE_STREAM), cue: CUE, area: [{ startFrame: 100, endFrame: 130, bounds: outsideBox }],
    geometry: 'landmark-zones', landmarks: null })
  assert.equal(free.state, 'free-certified')
  // zones are keyed by the frame: a stream whose zones live only at frame 0 gives nothing at 100..130
  const early = landmarkStreamForClearance(LANDMARKS)
  const onlyFrameZero = { ...early, zonesByFrame: new Map([[0, early.zonesByFrame.get(0)]]) }
  const borrowed = evaluateFaceCaptionClearance({ stream: sourceStreamForClearance(FACE_STREAM), cue: CUE, area: [{ startFrame: 100, endFrame: 130, bounds: CHIN }],
    geometry: 'landmark-zones', landmarks: onlyFrameZero })
  assert.equal(borrowed.state, 'occupied')
})
