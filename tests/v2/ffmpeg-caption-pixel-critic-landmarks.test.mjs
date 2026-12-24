import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createCaptionProjection } from '../../src/v2/domain/caption-canvas-projection.ts'
import { collectFaceSourceEvidenceStream } from '../../src/v2/domain/face-source-evidence-stream.ts'
import { createRenderPlacementPlan } from '../../src/v2/domain/render-placement-plan.ts'
import { FfmpegCaptionPixelCritic } from '../../src/v2/infrastructure/media/ffmpeg-caption-pixel-critic.ts'
import { sealedSourceWindow, sourceExpectation } from './helpers/face-source-envelope-v3.mjs'

/**
 * W70: the production pixel critic, on a REAL ffmpeg-decoded MP4 and its caption-free control, with a landmark veto stand-in that
 * returns a fixed zone. It proves the wiring: the veto sees the caption-FREE frame of every placed cue, a zone under the ink is a
 * hard `SUBTITLE_FACE_OVERLAP_IN_PIXELS`, a zone away from the ink is silent, a critic without the veto reports it as unavailable,
 * and a veto that throws is a failed measurement, never a pass. The OpenVINO regressor behind the real veto is proved in
 * `face-landmarks.integration.mjs`; here the zone is a given.
 */
const require = createRequire(import.meta.url)
const FFMPEG = process.env.FFMPEG_BIN ?? require('ffmpeg-static')
const CANVAS = Object.freeze({ width: 960, height: 540 })
const FPS = 30
const FRAMES = 60
const clip = { id: 'clip-1', sourceArtifactId: 'source-1', timelineInFrame: 0, timelineOutFrame: FRAMES, sourceInFrame: 0, sourceOutFrame: FRAMES, rate: 1 }
const stream = collectFaceSourceEvidenceStream([sealedSourceWindow({ start: 0, end: FRAMES, rowsAt: () => [[0.9, 0, 0, 0.03, 0.05]] })], sourceExpectation({ sourceDurationFrames: FRAMES }))
const projection = createCaptionProjection({ layout: { canvas: CANVAS }, sources: [{ artifactId: 'source-1', width: 1280, height: 720 }], clips: [clip] })
const plan = createRenderPlacementPlan({
  format: '16:9', canvas: CANVAS, durationFrames: FRAMES, subtitlePresetId: 'kinetic', elements: [],
  subtitleAnchor: { fps: FPS, cues: [{ id: 'cue-a', startFrame: 10, endFrame: 40 }], faceClearance: { projection, evidence: [{ sourceArtifactId: 'source-1', stream }] } },
})
const decision = plan.subtitleAnchorPlan.decisions[0]
const run = (...args) => execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, timeout: 120_000 })

// the band the plan chose, as the ink the caption would leave on it
const band = decision.bounds
const px = (value, total) => Math.round(value * total)
const ink = { x: px(band.x + 0.1, CANVAS.width), y: px(band.y + 0.02, CANVAS.height), w: px(band.width - 0.2, CANVAS.width), h: px(band.height - 0.04, CANVAS.height) }

async function withFiles(body) {
  const directory = await mkdtemp(join(tmpdir(), 'apollo-w70-critic-'))
  try {
    const control = join(directory, 'control.mp4'), delivered = join(directory, 'delivered.mp4')
    const encode = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', '-r', String(FPS)]
    run('-f', 'lavfi', '-i', `color=c=0x303030:s=${CANVAS.width}x${CANVAS.height}:r=${FPS}:d=2`, ...encode, control)
    run('-i', control, '-vf', `drawbox=x=${ink.x}:y=${ink.y}:w=${ink.w}:h=${ink.h}:color=white:t=fill:enable='between(n,10,39)'`, ...encode, delivered)
    return await body({ control, delivered })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
const verify = (critic, files) => critic.verify({ plan, deliveredPath: files.delivered, renderControl: async () => ({ path: files.control }) })
const codes = (verification) => verification.issues.map((issue) => issue.code)
const vetoReturning = (zones, seen = []) => ({ id: 'test-zones', async detectZones(frame) {
  seen.push({ width: frame.width, height: frame.height, bytes: frame.rgb.byteLength, ink: frame.rgb[(ink.y + 2) * frame.width * 3 + (ink.x + 2) * 3] })
  return zones
} })

test('the plan under test puts the cue on a band, and the ink sits inside it', () => {
  assert.notEqual(decision.anchor, null)
  assert.ok(ink.w > 100 && ink.h > 8)
})

test('a landmark zone under the burned caption is a hard overlap, and the veto saw the caption-FREE frame', async () => {
  await withFiles(async (files) => {
    const seen = []
    const zone = { x: band.x + 0.3, y: band.y - 0.01, width: 0.2, height: band.height + 0.02 }
    const verification = await verify(new FfmpegCaptionPixelCritic({ ffmpegPath: FFMPEG, landmarkVeto: vetoReturning([zone], seen) }), files)
    assert.equal(verification.measurement, 'completed')
    assert.equal(verification.landmarkVeto, 'ran')
    assert.ok(codes(verification).includes('SUBTITLE_FACE_OVERLAP_IN_PIXELS'), codes(verification).join(','))
    assert.ok(verification.issues.find((issue) => issue.code === 'SUBTITLE_FACE_OVERLAP_IN_PIXELS').severity === 'hard')
    assert.ok(seen.length > 0)
    assert.ok(seen.every((frame) => frame.width === 960 && frame.height === 540 && frame.bytes === 960 * 540 * 3))
    assert.ok(seen.every((frame) => frame.ink > 0x20 && frame.ink < 0x40), 'the veto reads the control, where the ink is not drawn yet')
  })
})

test('a zone away from the ink, or no zone at all, raises nothing and still counts as the veto having run', async () => {
  await withFiles(async (files) => {
    for (const zones of [[{ x: 0.05, y: 0.05, width: 0.2, height: 0.2 }], []]) {
      const verification = await verify(new FfmpegCaptionPixelCritic({ ffmpegPath: FFMPEG, landmarkVeto: vetoReturning(zones) }), files)
      assert.equal(verification.measurement, 'completed')
      assert.equal(verification.landmarkVeto, 'ran')
      assert.equal(codes(verification).includes('SUBTITLE_FACE_OVERLAP_IN_PIXELS'), false, JSON.stringify(zones))
    }
  })
})

test('without a landmark veto the critic says so and behaves as before', async () => {
  await withFiles(async (files) => {
    const verification = await verify(new FfmpegCaptionPixelCritic({ ffmpegPath: FFMPEG }), files)
    assert.equal(verification.measurement, 'completed')
    assert.equal(verification.landmarkVeto, 'unavailable')
    assert.ok(codes(verification).includes('FACE_PIXEL_CHECK_UNAVAILABLE'))
    assert.equal(codes(verification).includes('SUBTITLE_FACE_OVERLAP_IN_PIXELS'), false)
  })
})

test('a landmark veto that throws is a failed measurement, never a pass', async () => {
  await withFiles(async (files) => {
    const broken = { id: 'broken', async detectZones() { throw new Error('regressor down') } }
    const verification = await verify(new FfmpegCaptionPixelCritic({ ffmpegPath: FFMPEG, landmarkVeto: broken }), files)
    assert.equal(verification.measurement, 'failed')
    assert.equal(verification.landmarkVeto, 'unavailable')
  })
})
