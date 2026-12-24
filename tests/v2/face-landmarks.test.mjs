import assert from 'node:assert/strict'
import test from 'node:test'

import { calculateCanonicalHash } from '../../src/v2/domain/canonical-hash.ts'
import {
  FACE_LANDMARK_MODEL, FACE_LANDMARK_POLICY, FACE_LANDMARK_POLICY_ID, FACE_LANDMARK_POLICY_SHA256, FACE_LANDMARK_REASONS,
  decodeFaceLandmarkTensor, faceLandmarkZone, faceLandmarkZoneFromTensor, landmarksInFrame, zoneOverlapsBounds,
} from '../../src/v2/domain/face-landmarks.ts'
import { FRONTAL_POINTS, tensorBytes } from './helpers/face-landmark-envelope.mjs'

/**
 * W70: the pure part of the landmark evidence. The points used here are SYNTHETIC frontal points: these tests pin the
 * invariants of the decoder, the plausibility test and the zone, not the accuracy of any regressor.
 */
const FRAME = Object.freeze({ width: 1280, height: 720 })
const BOX = Object.freeze([0.30, 0.05, 0.70, 0.95])
const near = (actual, expected, tolerance = 1e-5) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`)
const points = (overrides = {}) => Object.entries(overrides).reduce((acc, [index, value]) => { acc[Number(index)] = value; return acc }, FRONTAL_POINTS.map((point) => [...point]))

test('the policy is pinned, versioned, honest about what it does not claim, and every number is declared as unmeasured', () => {
  assert.equal(FACE_LANDMARK_POLICY.id, FACE_LANDMARK_POLICY_ID)
  assert.equal(FACE_LANDMARK_POLICY_SHA256, calculateCanonicalHash(FACE_LANDMARK_POLICY))
  assert.match(FACE_LANDMARK_POLICY_SHA256, /^[a-f0-9]{64}$/)
  assert.equal(FACE_LANDMARK_POLICY.claims.faceSafety, 'unknown')
  assert.equal(FACE_LANDMARK_POLICY.claims.qualification, false)
  assert.equal(FACE_LANDMARK_POLICY.claims.humanGroundTruth, 'not-performed')
  assert.equal(FACE_LANDMARK_POLICY.claims.accuracyMeasured, false)
  for (const key of ['zone.marginSides', 'zone.marginAbove', 'zone.marginBelow', 'plausibility.interocularMinFractionOfBoxWidth', 'plausibility.interocularMaxFractionOfBoxWidth']) {
    assert.equal(FACE_LANDMARK_POLICY.parameterBasis[key], 'design-prior-unmeasured', key)
  }
  assert.equal(FACE_LANDMARK_MODEL.licenseSpdx, 'Apache-2.0')
  for (const value of [FACE_LANDMARK_MODEL.xmlSha256, FACE_LANDMARK_MODEL.binSha256, FACE_LANDMARK_MODEL.licenseSha256]) assert.match(value, /^[a-f0-9]{64}$/)
  assert.match(FACE_LANDMARK_MODEL.sourceCommit, /^[a-f0-9]{40}$/)
  assert.equal(FACE_LANDMARK_MODEL.outputBytes, FACE_LANDMARK_MODEL.outputFloats * 4)
  assert.equal(FACE_LANDMARK_MODEL.pointOrder.length, 5)
  assert.equal(FACE_LANDMARK_POLICY.crop.refuseClippedBox, true)
  assert.equal(FACE_LANDMARK_POLICY.crop.expansion, 0)
})

test('the decoder reads exactly 40 bytes as ten finite little-endian float32 inside [0, 1], and refuses anything else', () => {
  const ok = decodeFaceLandmarkTensor(tensorBytes())
  assert.equal(ok.ok, true)
  assert.equal(ok.points.length, 5)
  near(ok.points[0][0], 0.30); near(ok.points[2][1], 0.55); near(ok.points[4][0], 0.65)

  assert.deepEqual(decodeFaceLandmarkTensor(new Uint8Array(39)), { ok: false, reason: 'TENSOR_SIZE' })
  assert.deepEqual(decodeFaceLandmarkTensor(new Uint8Array(41)), { ok: false, reason: 'TENSOR_SIZE' })
  assert.deepEqual(decodeFaceLandmarkTensor([1, 2, 3]), { ok: false, reason: 'TENSOR_SIZE' })

  const withValue = (index, value) => { const bytes = tensorBytes(); bytes.writeFloatLE(value, index * 4); return bytes }
  assert.deepEqual(decodeFaceLandmarkTensor(withValue(3, Number.NaN)), { ok: false, reason: 'TENSOR_NOT_FINITE' })
  assert.deepEqual(decodeFaceLandmarkTensor(withValue(9, Number.POSITIVE_INFINITY)), { ok: false, reason: 'TENSOR_NOT_FINITE' })
  assert.deepEqual(decodeFaceLandmarkTensor(withValue(0, -0.01)), { ok: false, reason: 'TENSOR_OUT_OF_RANGE' })
  assert.deepEqual(decodeFaceLandmarkTensor(withValue(5, 1.01)), { ok: false, reason: 'TENSOR_OUT_OF_RANGE' })
  // a view into a larger buffer is read at its own offset, not at the start of the backing store
  const padded = Buffer.concat([Buffer.alloc(8, 0xff), tensorBytes()])
  assert.equal(decodeFaceLandmarkTensor(padded.subarray(8)).ok, true)
})

test('points are mapped from the crop into the frame through the box that was cropped', () => {
  const mapped = landmarksInFrame(BOX, FRONTAL_POINTS)
  near(mapped[0][0], 0.30 + 0.30 * 0.40); near(mapped[0][1], 0.05 + 0.35 * 0.90)
  near(mapped[4][0], 0.30 + 0.65 * 0.40); near(mapped[4][1], 0.05 + 0.78 * 0.90)
})

test('the zone is the box of the five points plus margins in interocular distances of FRAME pixels', () => {
  const result = faceLandmarkZone(BOX, FRAME, FRONTAL_POINTS)
  assert.equal(result.ok, true)
  const interocularPx = 0.16 * FRAME.width
  near(result.zone.interocularPx, interocularPx, 1e-3)
  const [left, top, right, bottom] = result.zone.zoneXYXY
  const eyeY = 0.05 + 0.35 * 0.90, mouthY = 0.05 + 0.78 * 0.90
  near(left, 0.42 - (0.5 * interocularPx) / FRAME.width); near(right, 0.58 + (0.5 * interocularPx) / FRAME.width)
  near(top, eyeY - (0.6 * interocularPx) / FRAME.height); near(bottom, mouthY + (0.5 * interocularPx) / FRAME.height)
  // the zone lies inside the face box and leaves the chin and the forehead outside it
  assert.ok(top > BOX[1] && bottom < BOX[3] && left > BOX[0] && right < BOX[2])
  assert.ok(Object.isFrozen(result.zone) && Object.isFrozen(result.zone.zoneXYXY))
})

test('the margins are the same number of pixels whatever the aspect of the frame (not a fraction of the box or of the frame)', () => {
  const margins = (frame) => {
    const { zone } = faceLandmarkZone(BOX, frame, FRONTAL_POINTS)
    const mapped = landmarksInFrame(BOX, FRONTAL_POINTS)
    const minX = Math.min(...mapped.map((p) => p[0])), maxY = Math.max(...mapped.map((p) => p[1])), minY = Math.min(...mapped.map((p) => p[1]))
    return { sidePx: (minX - zone.zoneXYXY[0]) * frame.width, abovePx: (minY - zone.zoneXYXY[1]) * frame.height, belowPx: (zone.zoneXYXY[3] - maxY) * frame.height, iod: zone.interocularPx }
  }
  for (const frame of [FRAME, { width: 720, height: 1280 }, { width: 1000, height: 1000 }]) {
    const got = margins(frame)
    near(got.sidePx, 0.5 * got.iod, 1e-3); near(got.abovePx, 0.6 * got.iod, 1e-3); near(got.belowPx, 0.5 * got.iod, 1e-3)
  }
})

test('a zone never leaves the frame', () => {
  const edgeBox = [0.60, 0.50, 1.00, 1.00]
  const result = faceLandmarkZone(edgeBox, FRAME, points({ 0: [0.20, 0.30], 1: [0.90, 0.30], 2: [0.55, 0.55], 3: [0.30, 0.80], 4: [0.80, 0.97] }))
  assert.equal(result.ok, true)
  for (const value of result.zone.zoneXYXY) assert.ok(value >= 0 && value <= 1)
  assert.equal(result.zone.zoneXYXY[2], 1)
})

test('points that do not describe an upright face yield no zone, each with its own reason', () => {
  const reason = (given, box = BOX, frame = FRAME) => faceLandmarkZone(box, frame, given).reason
  assert.equal(reason(points({ 0: [0.70, 0.35], 1: [0.30, 0.35] })), 'EYES_OUT_OF_ORDER')
  assert.equal(reason(points({ 3: [0.65, 0.78], 4: [0.35, 0.78] })), 'MOUTH_OUT_OF_ORDER')
  assert.equal(reason(points({ 2: [0.50, 0.20] })), 'VERTICAL_ORDER')
  assert.equal(reason(points({ 2: [0.50, 0.90] })), 'VERTICAL_ORDER')
  assert.equal(reason(points({ 0: [0.49, 0.35], 1: [0.51, 0.35] })), 'INTEROCULAR_TOO_SMALL')
  assert.equal(reason(points({ 0: [0.02, 0.35], 1: [0.98, 0.35] })), 'INTEROCULAR_TOO_LARGE')
  assert.equal(reason(FRONTAL_POINTS, [0.30, 0.05, 0.30, 0.95]), 'BOX_DEGENERATE')
  assert.equal(reason(FRONTAL_POINTS, BOX, { width: 0, height: 720 }), 'BOX_DEGENERATE')
  for (const code of ['EYES_OUT_OF_ORDER', 'MOUTH_OUT_OF_ORDER', 'VERTICAL_ORDER', 'INTEROCULAR_TOO_SMALL', 'INTEROCULAR_TOO_LARGE', 'BOX_DEGENERATE']) {
    assert.ok(FACE_LANDMARK_REASONS.includes(code), code)
  }
})

test('tensor to zone is one answer: a refused tensor never reaches the geometry, and the same bytes always give the same zone', () => {
  assert.equal(faceLandmarkZoneFromTensor(BOX, FRAME, new Uint8Array(12)).reason, 'TENSOR_SIZE')
  const a = faceLandmarkZoneFromTensor(BOX, FRAME, tensorBytes())
  const b = faceLandmarkZoneFromTensor(BOX, FRAME, tensorBytes())
  assert.equal(a.ok, true)
  assert.deepEqual(a.zone.zoneXYXY, b.zone.zoneXYXY)
  assert.equal(calculateCanonicalHash(a.zone), calculateCanonicalHash(b.zone))
})

test('overlap with a band is closed: touching the zone counts as covering it', () => {
  const zone = [0.34, 0.20, 0.66, 0.89]
  assert.equal(zoneOverlapsBounds(zone, { x: 0.07, y: 0.42, width: 0.86, height: 0.16 }), true)
  assert.equal(zoneOverlapsBounds(zone, { x: 0.07, y: 0.90, width: 0.86, height: 0.05 }), false)
  assert.equal(zoneOverlapsBounds(zone, { x: 0.07, y: 0.89, width: 0.86, height: 0.05 }), true, 'touching edge')
  assert.equal(zoneOverlapsBounds(zone, { x: 0.67, y: 0.30, width: 0.2, height: 0.2 }), false)
})
