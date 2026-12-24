import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import sharp from 'sharp'

import { FRONTAL_POINTS } from './helpers/face-landmark-envelope.mjs'
import { sealedLandmarkEnvelope } from './helpers/face-landmark-envelope.mjs'
import { sealedSourceWindow, sourceExpectation, sourceSample, sourceWindowInput } from './helpers/face-source-envelope-v3.mjs'

const { OpenvinoLandmarks0009Regressor } = await import('../../src/v2/infrastructure/perception/openvino-landmarks0009-regressor.ts')
const { LandmarkZonePixelVeto } = await import('../../src/v2/infrastructure/perception/landmark-zone-pixel-veto.ts')
const { OpenvinoPixelOracle } = await import('../../src/v2/infrastructure/perception/openvino-pixel-oracle.ts')
const { FfmpegCaptionPixelCritic } = await import('../../src/v2/infrastructure/media/ffmpeg-caption-pixel-critic.ts')
const { FACE_LANDMARK_MODEL, faceLandmarkZoneFromTensor, decodeFaceLandmarkTensor, landmarksInFrame } = await import('../../src/v2/domain/face-landmarks.ts')
const { collectFaceLandmarkSourceStream, landmarkStreamForClearance } = await import('../../src/v2/domain/face-landmark-evidence.ts')
const { collectFaceSourceEvidenceStream, sourceStreamForClearance } = await import('../../src/v2/domain/face-source-evidence-stream.ts')
const { evaluateFaceCaptionClearance } = await import('../../src/v2/domain/face-caption-clearance.ts')
const { createFaceProducerEnvelopeV3 } = await import('../../src/v2/domain/face-producer-envelope-v3.ts')
const { PIXEL_ORACLE_MODELS } = await import('../../src/v2/domain/pixel-face-oracle.ts')
const { createRenderPlacementPlan } = await import('../../src/v2/domain/render-placement-plan.ts')
const { createCaptionProjection } = await import('../../src/v2/domain/caption-canvas-projection.ts')
const { FINAL_CAPTION_ANCHOR_POLICY, FINAL_CAPTION_CERTIFICATION_POLICY_SHA256 } = await import('../../src/v2/domain/final-caption-certification.ts')
const { calculateCanonicalHash } = await import('../../src/v2/domain/canonical-hash.ts')

/**
 * W70 integration proof on the REAL OpenVINO runtime and the REAL landmark model, and the runner of the criteria pre-registered in
 * docs/quality/w70-face-landmark-preregistration-v1.md (A1 validity, A2 determinism, A3 geometric controls, A4 pixel critic, A6 model
 * integrity) on the two calibration photographs named there. It never reads the sealed W62 holdout.
 *
 * It needs the runtime and the models, which no hosted runner has, so it is declared unrun in the CI wiring test (with its reason).
 * Set the variables below to run it; set APOLLO_W70_RESULTS_OUT to a path to keep the measurements as JSON.
 *   APOLLO_W70_PYTHON, APOLLO_W70_PYTHONPATH (openvino, opencv and numpy; platform delimiter), APOLLO_W70_LANDMARK_MODEL_DIR,
 *   APOLLO_W70_V9_MODEL_DIR, APOLLO_W70_RETAIL_MODEL_DIR, APOLLO_W70_BASE (the calibration corpus root).
 */
const REQUIRED = ['APOLLO_W70_PYTHON', 'APOLLO_W70_PYTHONPATH', 'APOLLO_W70_LANDMARK_MODEL_DIR', 'APOLLO_W70_V9_MODEL_DIR', 'APOLLO_W70_RETAIL_MODEL_DIR', 'APOLLO_W70_BASE']
const missing = REQUIRED.filter((name) => !process.env[name])
const skip = missing.length > 0 ? `the OpenVINO runtime or the models are not configured here (missing: ${missing.join(', ')})` : false
const require = createRequire(import.meta.url)

const PHOTOS = Object.freeze([
  { id: '1580caef8efed517', sha256: 'a1984a325bbc9d3516236bd3a3fc7d82fce55c6d246a2b5f037bcfbb16c1b039', width: 1024, height: 1024, human: [0.40794224, 0.20036101, 0.51805055, 0.33212996] },
  { id: '9295ab265fafd8e5', sha256: 'b3c62f4f9ccbfea418c3e007fce952339ffe6a44b635b888e5457845508aba6a', width: 1024, height: 768, human: [0.5875, 0.31875, 0.7015625, 0.46875] },
])
const CANVAS = Object.freeze({ width: 960, height: 540 })
const FPS = 30
const CUE_FRAMES = Object.freeze({ startFrame: 100, endFrame: 130 })
const INK_HEIGHT_FRACTION = 0.045
const INK_OUTLINE_PX = 3 // the black contour drawn around the white block, which the critic also sees as caption ink

const hashFile = async (path) => { const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex') }
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const iou = (a, b) => {
  const w = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), h = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
  const inter = w * h
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter)
}
const results = { policy: null, model: null, runtime: null, photos: [], failures: [] }
const criterion = (ok, message) => { if (!ok) results.failures.push(message) }

async function runtime() {
  const python = process.env.APOLLO_W70_PYTHON
  const modelDirectory = process.env.APOLLO_W70_LANDMARK_MODEL_DIR
  // A6: the model bytes are the pinned ones, before any run
  const [xml, bin] = await Promise.all([hashFile(join(modelDirectory, 'landmarks-regression-retail-0009.xml')), hashFile(join(modelDirectory, 'landmarks-regression-retail-0009.bin'))])
  assert.equal(xml, FACE_LANDMARK_MODEL.xmlSha256, 'A6: model xml is not the pinned one')
  assert.equal(bin, FACE_LANDMARK_MODEL.binSha256, 'A6: model bin is not the pinned one')
  const bridgePath = fileURLToPath(new URL('../../src/v2/infrastructure/perception/openvino_landmarks0009_bridge.py', import.meta.url))
  const oracleBridgePath = fileURLToPath(new URL('../../src/v2/infrastructure/perception/openvino_pixel_oracle_bridge.py', import.meta.url))
  const [pythonSha, bridgeSha, oracleBridgeSha] = await Promise.all([hashFile(python), hashFile(bridgePath), hashFile(oracleBridgePath)])
  const regressor = new OpenvinoLandmarks0009Regressor({ pythonExecutable: python, pythonExecutableSha256: pythonSha, pythonModulePath: process.env.APOLLO_W70_PYTHONPATH,
    modelDirectory, bridgePath, bridgeSha256: bridgeSha, timeoutMs: 180_000 })
  const oracle = new OpenvinoPixelOracle({ pythonExecutable: python, pythonExecutableSha256: pythonSha, pythonModulePath: process.env.APOLLO_W70_PYTHONPATH,
    v9ModelDirectory: process.env.APOLLO_W70_V9_MODEL_DIR, retailModelDirectory: process.env.APOLLO_W70_RETAIL_MODEL_DIR, bridgePath: oracleBridgePath, bridgeSha256: oracleBridgeSha })
  return { regressor, oracle, ffmpegPath: process.env.FFMPEG_BIN ?? require('ffmpeg-static'), pythonSha, bridgeSha }
}

/** Decodes the photo to a lossless PNG the oracle and the regressor read, and checks it is exactly the pre-registered file. */
async function prepare(photo, directory) {
  const bytes = await readFile(join(process.env.APOLLO_W70_BASE, 'corpus-v5', 'mirror', 'validation', `${photo.id}.jpg`))
  assert.equal(sha256(bytes), photo.sha256, `${photo.id}: the file is not the pre-registered one`)
  const meta = await sharp(bytes).metadata()
  assert.deepEqual([meta.width, meta.height], [photo.width, photo.height])
  await sharp(bytes).png().toFile(join(directory, 'frame.png'))
}

const readV9 = async (ctx, directory) => {
  const analysis = await ctx.oracle.analyze({ framesDirectory: directory, frames: [{ id: 'f', file: 'frame.png' }], pairs: [] })
  const reading = analysis.frames[0].readings.find((entry) => entry.modelId === PIXEL_ORACLE_MODELS.v9.id)
  assert.equal(reading.status, 'observed', 'the V9 reading of the photo')
  return reading.boxes.map((entry) => ({ xyxy: [entry.box.x, entry.box.y, entry.box.x + entry.box.width, entry.box.y + entry.box.height], confidence: entry.confidence, clipped: entry.clipped }))
}

async function regress(ctx, directory, boxes) {
  return ctx.regressor.regress({ framesDirectory: directory, frames: [{ id: 'f', file: 'frame.png' }],
    crops: boxes.map((boxXYXY, index) => ({ id: `c${index}`, frameId: 'f', boxXYXY })) })
}

const landmarkFace = (box, crop) => crop && crop.status === 'ok'
  ? { boxXYXY: [...box], status: 'observed', refusal: null, rawOutputBase64: Buffer.from(crop.rawOutput).toString('base64'), rawOutputSha256: crop.rawOutputSha256 }
  : { boxXYXY: [...box], status: 'refused', refusal: 'REGRESSOR_ERROR', rawOutputBase64: null, rawOutputSha256: null }

/** A3: the six geometric controls on one real face. */
function geometricControls({ photo, faceStream, landmarkStream, face, tamperedStream, frameSize }) {
  const [px] = [1 / frameSize.height]
  const stream = sourceStreamForClearance(faceStream)
  const cue = { startFrame: 60, endFrame: 90 }
  const clearance = (bounds, landmarks) => evaluateFaceCaptionClearance({ stream, cue, area: [{ startFrame: 60, endFrame: 90, bounds }], geometry: 'landmark-zones',
    landmarks: landmarks ? landmarkStreamForClearance(landmarks) : null }).state
  const [eyeA, eyeB, , mouthA, mouthB] = face.points
  const eyeY = (eyeA[1] + eyeB[1]) / 2, mouthY = (mouthA[1] + mouthB[1]) / 2
  const eyesBand = { x: eyeA[0], y: eyeY - px, width: eyeB[0] - eyeA[0], height: 2 * px }
  const mouthBand = { x: mouthA[0], y: mouthY - px, width: mouthB[0] - mouthA[0], height: 2 * px }
  const belowTop = face.zoneXYXY[3] + px
  const belowAvailable = belowTop + px <= face.boxXYXY[3] && face.zoneXYXY[3] < 1
  const belowBand = belowAvailable ? { x: face.boxXYXY[0], y: belowTop, width: face.boxXYXY[2] - face.boxXYXY[0], height: face.boxXYXY[3] - belowTop } : null
  const control = (name, expected, got) => ({ name, expected, got, applicable: got !== 'n/a', pass: got === 'n/a' || got === expected })
  return [
    control('1 eyes with landmarks', 'occupied', clearance(eyesBand, landmarkStream)),
    control('2 mouth with landmarks', 'occupied', clearance(mouthBand, landmarkStream)),
    control('3 below the zone, inside the box, with landmarks', 'free-certified', belowBand ? clearance(belowBand, landmarkStream) : 'n/a'),
    control('4 eyes without landmarks', 'occupied', clearance(eyesBand, null)),
    control('5 below the zone without landmarks', 'occupied', belowBand ? clearance(belowBand, null) : 'n/a'),
    { name: '6 tampered landmark evidence is never free-certified', expected: 'not free-certified', got: belowBand ? clearance(belowBand, tamperedStream) : 'n/a',
      applicable: Boolean(belowBand), pass: !belowBand || clearance(belowBand, tamperedStream) !== 'free-certified' },
  ]
}

function ffmpeg(ctx, args) { execFileSync(ctx.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, timeout: 180_000 }) }
function decodeFrame(ctx, path, frame) {
  const out = execFileSync(ctx.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-i', path, '-vf', `select='eq(n,${frame})'`, '-fps_mode', 'passthrough', '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: CANVAS.width * CANVAS.height * 3 + 4096, windowsHide: true })
  assert.equal(out.byteLength, CANVAS.width * CANVAS.height * 3)
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
}

const cleanStream = collectFaceSourceEvidenceStream([sealedSourceWindow({ start: 0, end: 300, rowsAt: () => [[0.9, 0, 0, 0.03, 0.05]] })], sourceExpectation())
const clip = { id: 'clip-1', sourceArtifactId: 'source-1', timelineInFrame: 0, timelineOutFrame: 300, sourceInFrame: 0, sourceOutFrame: 300, rate: 1 }
const critiquePlan = () => createRenderPlacementPlan({
  format: '16:9', canvas: CANVAS, durationFrames: 300, subtitlePresetId: 'kinetic', elements: [],
  subtitleAnchor: { fps: FPS, cues: [{ id: 'cue-1', ...CUE_FRAMES }], faceClearance: {
    projection: createCaptionProjection({ layout: { canvas: CANVAS }, sources: [{ artifactId: 'source-1', width: 1280, height: 720 }], clips: [clip] }),
    evidence: [{ sourceArtifactId: 'source-1', stream: cleanStream }] } },
})

/** A4: the delivered MP4 with synthetic ink, judged by the production critic with the landmark veto, on the real photograph. */
async function pixelControls(ctx, photo, directory, population) {
  const scale = CANVAS.height / photo.height
  const scaledWidth = Math.round(photo.width * scale), offsetX = Math.floor((CANVAS.width - scaledWidth) / 2)
  const canvasPng = join(directory, 'canvas.png')
  await sharp(join(directory, 'frame.png')).resize(scaledWidth, CANVAS.height).extend({ left: offsetX, right: CANVAS.width - scaledWidth - offsetX, top: 0, bottom: 0, background: '#000000' }).png().toFile(canvasPng)
  const control = join(directory, 'control.mp4')
  const encode = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', '-t', '10', '-r', String(FPS)]
  ffmpeg(ctx, ['-loop', '1', '-framerate', String(FPS), '-i', canvasPng, ...encode, control])
  const toCanvas = (xyxy) => [(offsetX + xyxy[0] * scaledWidth) / CANVAS.width, xyxy[1], (offsetX + xyxy[2] * scaledWidth) / CANVAS.width, xyxy[3]]
  const mapped = population.map((face) => toCanvas(face.xyxy))
  const faces = { id: 'v9-reading-mapped-onto-the-canvas', async detect() { return mapped.map((b) => ({ x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1] })) } }
  const veto = new LandmarkZonePixelVeto({ faces, regressor: ctx.regressor, workRoot: directory })
  // where the veto itself puts the zone on the caption-free frame the critic will decode
  const controlFrame = { width: CANVAS.width, height: CANVAS.height, rgb: decodeFrame(ctx, control, 115) }
  const [zone] = await veto.detectZones(controlFrame)
  if (!zone) return { applicable: false, reason: 'the veto produced no zone on the canvas frame', cases: [] }
  const png = await sharp(Buffer.from(controlFrame.rgb), { raw: { width: CANVAS.width, height: CANVAS.height, channels: 3 } }).png().toBuffer()
  await writeFile(join(directory, 'control-frame.png'), png)
  const analysis = await ctx.regressor.regress({ framesDirectory: directory, frames: [{ id: 'f', file: 'control-frame.png' }], crops: [{ id: 'c0', frameId: 'f', boxXYXY: mapped[0] }] })
  const zoneResult = faceLandmarkZoneFromTensor(mapped[0], CANVAS, analysis.crops[0].rawOutput)
  assert.equal(zoneResult.ok, true, 'the canvas-frame landmarks are plausible')
  const points = zoneResult.zone.points
  const toPx = (x, y) => [Math.round(x * CANVAS.width), Math.round(y * CANVAS.height)]
  const inkH = Math.round(CANVAS.height * INK_HEIGHT_FRACTION), inkW = 4 * inkH
  const eyeC = toPx((points[0][0] + points[1][0]) / 2, (points[0][1] + points[1][1]) / 2)
  const mouthC = toPx((points[3][0] + points[4][0]) / 2, (points[3][1] + points[4][1]) / 2)
  const boxPx = [mapped[0][0] * CANVAS.width, mapped[0][1] * CANVAS.height, mapped[0][2] * CANVAS.width, mapped[0][3] * CANVAS.height]
  const zonePx = [zone.x * CANVAS.width, zone.y * CANVAS.height, (zone.x + zone.width) * CANVAS.width, (zone.y + zone.height) * CANVAS.height]
  // executor v2 (adendo 2): the 2 px gap is measured from the OUTLINE of the ink, which reaches INK_OUTLINE_PX above the white block
  const belowTop = Math.ceil(zonePx[3]) + 2 + INK_OUTLINE_PX, belowHeight = Math.floor(boxPx[3]) - belowTop
  const cases = [
    { name: 'i ink over the eyes', ink: { x: eyeC[0] - inkW / 2, y: eyeC[1] - inkH / 2, w: inkW, h: inkH }, expectOverlap: true },
    { name: 'ii ink over the mouth', ink: { x: mouthC[0] - inkW / 2, y: mouthC[1] - inkH / 2, w: inkW, h: inkH }, expectOverlap: true },
    belowHeight >= 4
      ? { name: 'iii ink below the zone, inside the box', ink: { x: Math.round((boxPx[0] + boxPx[2]) / 2 - Math.min(inkW, boxPx[2] - boxPx[0]) / 2), y: belowTop, w: Math.round(Math.min(inkW, boxPx[2] - boxPx[0])), h: belowHeight }, expectOverlap: false }
      : { name: 'iii ink below the zone, inside the box', notApplicable: `the box leaves ${belowHeight} px below the zone` },
    { name: 'iv ink outside the box', ink: { x: Math.max(4, Math.round(boxPx[0] - inkW - 24)), y: Math.round((boxPx[1] + boxPx[3]) / 2 - inkH / 2), w: inkW, h: inkH }, expectOverlap: false },
  ]
  const plan = critiquePlan()
  const out = []
  for (const [index, entry] of cases.entries()) {
    if (entry.notApplicable) { out.push({ name: entry.name, applicable: false, reason: entry.notApplicable, pass: true }); continue }
    const { x, y, w, h } = entry.ink
    const delivered = join(directory, `delivered-${index}.mp4`)
    const enable = `enable='between(n,${CUE_FRAMES.startFrame},${CUE_FRAMES.endFrame - 1})'`
    ffmpeg(ctx, ['-i', control, '-vf', `drawbox=x=${x - INK_OUTLINE_PX}:y=${y - INK_OUTLINE_PX}:w=${w + 2 * INK_OUTLINE_PX}:h=${h + 2 * INK_OUTLINE_PX}:color=black:t=fill:${enable},drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=white:t=fill:${enable}`, ...encode, delivered])
    const critic = new FfmpegCaptionPixelCritic({ ffmpegPath: ctx.ffmpegPath, landmarkVeto: veto })
    const verification = await critic.verify({ plan, deliveredPath: delivered, renderControl: async () => ({ path: control }) })
    const codes = verification.issues.map((issue) => issue.code)
    const overlapped = codes.includes('SUBTITLE_FACE_OVERLAP_IN_PIXELS')
    const withoutVeto = await new FfmpegCaptionPixelCritic({ ffmpegPath: ctx.ffmpegPath }).verify({ plan, deliveredPath: delivered, renderControl: async () => ({ path: control }) })
    out.push({ name: entry.name, applicable: true, ink: entry.ink, measurement: verification.measurement, landmarkVeto: verification.landmarkVeto, codes, overlapped, expectOverlap: entry.expectOverlap,
      withoutVetoCodes: withoutVeto.issues.map((issue) => issue.code), withoutVetoLandmarkVeto: withoutVeto.landmarkVeto,
      pass: verification.measurement === 'completed' && verification.landmarkVeto === 'ran' && overlapped === entry.expectOverlap &&
        withoutVeto.issues.some((issue) => issue.code === 'FACE_PIXEL_CHECK_UNAVAILABLE') && !withoutVeto.issues.some((issue) => issue.code === 'SUBTITLE_FACE_OVERLAP_IN_PIXELS') &&
        withoutVeto.landmarkVeto === 'unavailable' })
  }
  return { applicable: true, zonePx, boxPx, cases: out }
}

test('W70 real OpenVINO landmark regressor on the pre-registered calibration photos: A1 validity, A2 determinism, A3 controls, A4 pixel critic, A6 model integrity', { skip, timeout: 20 * 60_000 }, async () => {
  const ctx = await runtime()
  results.model = { id: FACE_LANDMARK_MODEL.id, xmlSha256: FACE_LANDMARK_MODEL.xmlSha256, binSha256: FACE_LANDMARK_MODEL.binSha256 }
  for (const photo of PHOTOS) {
    const directory = await mkdtemp(join(tmpdir(), 'apollo-w70-photo-'))
    try {
      await prepare(photo, directory)
      const v9 = await readV9(ctx, directory)
      const population = v9.filter((face) => !face.clipped && iou(face.xyxy, photo.human) >= 0.5)
      const others = v9.filter((face) => !population.includes(face))
      const record = { id: photo.id, v9Faces: v9.length, population: population.length, otherV9Faces: others.map((face) => ({ box: face.xyxy, confidence: face.confidence, clipped: face.clipped })) }
      results.photos.push(record)
      assert.ok(population.length >= 1, `A1 - no V9 detection matches the human box (IoU >= 0.5)`)

      // the detector evidence of the population, as the planner reads it (a synthetic window of the same boxes)
      const samples = Array.from({ length: 30 }, (_unused, index) => sourceSample({ sourceFrame: index * 5, rows: population.map((face) => [face.confidence, ...face.xyxy]), width: photo.width, height: photo.height }))
      const envelope = createFaceProducerEnvelopeV3(sourceWindowInput({ start: 0, end: 150, samples, overrides: { id: 'w70-face-envelope', sourceWidth: photo.width, sourceHeight: photo.height } }))
      const faceStream = collectFaceSourceEvidenceStream([envelope], sourceExpectation({ sourceDurationFrames: 150 }))
      assert.equal(faceStream.untrusted.length, 0)
      const boxes = faceStream.samples[0].detections.map((detection) => detection.boxXYXY)
      const first = await regress(ctx, directory, boxes), second = await regress(ctx, directory, boxes)
      record.producer = first.producer
      // A2: determinism, byte for byte
      record.a2 = first.crops.map((crop, index) => ({ sameBytes: crop.status === 'ok' && second.crops[index].status === 'ok' && crop.rawOutputSha256 === second.crops[index].rawOutputSha256, sha256: crop.rawOutputSha256 }))
      criterion(record.a2.every((entry) => entry.sameBytes), `${photo.id}: A2 two runs differ`)
      // A1: valid tensors and plausible faces
      record.a1 = first.crops.map((crop, index) => {
        if (crop.status !== 'ok') return { ok: false, reason: crop.reason }
        const decoded = decodeFaceLandmarkTensor(crop.rawOutput)
        const zone = faceLandmarkZoneFromTensor(boxes[index], { width: photo.width, height: photo.height }, crop.rawOutput)
        return { ok: zone.ok, reason: zone.ok ? null : zone.reason, pointsInCrop: decoded.ok ? decoded.points : null,
          metrics: zone.ok ? { zoneHeightOverBoxHeight: (zone.zone.zoneXYXY[3] - zone.zone.zoneXYXY[1]) / (boxes[index][3] - boxes[index][1]),
            freeFractionBelowZoneInBox: Math.max(0, boxes[index][3] - zone.zone.zoneXYXY[3]) / (boxes[index][3] - boxes[index][1]),
            interocularPx: zone.zone.interocularPx, interocularOverBoxWidth: zone.zone.interocularPx / ((boxes[index][2] - boxes[index][0]) * photo.width) } : null }
      })
      criterion(record.a1.every((entry) => entry.ok), `${photo.id}: A1 ${JSON.stringify(record.a1.map((entry) => entry.reason))}`)

      const landmarkEnvelope = sealedLandmarkEnvelope(faceStream, { producer: first.producer, faceFor: (box) => landmarkFace(box, first.crops[boxes.findIndex((candidate) => candidate.every((value, i) => value === box[i]))]) })
      const accepted = { workspaceId: 'workspace-1', acceptedProducers: [first.producer] }
      const landmarkStream = collectFaceLandmarkSourceStream([landmarkEnvelope], faceStream, accepted)
      assert.deepEqual(landmarkStream.untrusted, [])
      const tamperedEnvelope = JSON.parse(JSON.stringify(landmarkEnvelope))
      tamperedEnvelope.samples[0].faces[0].rawOutputBase64 = Buffer.alloc(40).toString('base64')
      const tamperedStream = collectFaceLandmarkSourceStream([tamperedEnvelope], faceStream, accepted)
      assert.equal(tamperedStream.untrusted.length, 1)
      record.a3 = []
      for (const face of landmarkStream.samples.find((sample) => sample.sourceFrame === 60).faces) {
        record.a3.push(geometricControls({ photo, faceStream, landmarkStream, face, tamperedStream, frameSize: { width: photo.width, height: photo.height } }))
      }
      criterion(record.a3.flat().every((entry) => entry.pass), `${photo.id}: A3 ${JSON.stringify(record.a3.flat().filter((entry) => !entry.pass))}`)

      record.a4 = await pixelControls(ctx, photo, directory, population)
      criterion(record.a4.cases.every((entry) => entry.pass), `${photo.id}: A4 ${JSON.stringify(record.a4.cases.filter((entry) => !entry.pass))}`)
    } catch (error) {
      criterion(false, `${photo.id}: the run threw: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
  // A5 (part): the policies of the final export are untouched by this capability
  results.policy = { finalCertificationPolicySha256: FINAL_CAPTION_CERTIFICATION_POLICY_SHA256, finalAnchorPolicySha256: calculateCanonicalHash(FINAL_CAPTION_ANCHOR_POLICY) }
  assert.deepEqual({ ...FINAL_CAPTION_ANCHOR_POLICY }, { onNoSafeRegion: 'omit-and-list', faceMarginFallback: 'observed-box' })
  if (process.env.APOLLO_W70_RESULTS_OUT) await writeFile(process.env.APOLLO_W70_RESULTS_OUT, JSON.stringify(results, null, 2))
  assert.deepEqual(results.failures, [], 'a pre-registered criterion failed; the measurements are in the results file')
})

test('W70 the integration fixtures themselves are consistent (always runs): synthetic frontal points stay inside the plausibility rules', () => {
  const points = landmarksInFrame([0.3, 0.05, 0.7, 0.95], FRONTAL_POINTS)
  assert.equal(points.length, 5)
  assert.ok(points.every(([x, y]) => x > 0.3 && x < 0.7 && y > 0.05 && y < 0.95))
})
