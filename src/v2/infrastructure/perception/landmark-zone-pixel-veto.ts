import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'

import type { FaceLandmarkRegressor } from '../../application/ports/face-landmark-regressor.ts'
import type { PixelFaceLandmarkVeto, PixelFaceVetoDetector } from '../../application/ports/caption-pixel-critic.ts'
import { DomainError } from '../../domain/errors.ts'
import { faceLandmarkZoneFromTensor, type FaceBoxXYXY } from '../../domain/face-landmarks.ts'
import type { NormalizedBounds } from '../../domain/output-spec.ts'

/**
 * Protected zones (eyes, nose, mouth) of the faces on a caption-free frame, for the caption pixel critic: a face source finds the
 * boxes, the landmark regressor reads the crop of each, and the domain turns the raw tensor into a zone with the same policy the
 * planner uses. A box that touches the frame edge is not a tight face crop and gets no zone, exactly as the planner refuses a
 * clipped detection. A face with no zone yields nothing here (the face veto, when wired, still covers its box).
 *
 * The `faces` source decides which faces exist. For the check to be a second opinion it should not be the detector the plan's
 * clearance was decided on; `id` names the composition so a receipt can say what ran.
 */
const EDGE_EPSILON = 1e-6

function toXYXY(box: Readonly<NormalizedBounds>): FaceBoxXYXY | null {
  const xyxy: FaceBoxXYXY = [box.x, box.y, box.x + box.width, box.y + box.height]
  if (xyxy[0] <= EDGE_EPSILON || xyxy[1] <= EDGE_EPSILON || xyxy[2] >= 1 - EDGE_EPSILON || xyxy[3] >= 1 - EDGE_EPSILON) return null
  return xyxy[0] < xyxy[2] && xyxy[1] < xyxy[3] ? xyxy : null
}

export class LandmarkZonePixelVeto implements PixelFaceLandmarkVeto {
  readonly id: string
  private readonly faces: PixelFaceVetoDetector
  private readonly regressor: FaceLandmarkRegressor
  private readonly workRoot: string

  constructor(options: Readonly<{ faces: PixelFaceVetoDetector; regressor: FaceLandmarkRegressor; workRoot?: string }>) {
    this.faces = options.faces
    this.regressor = options.regressor
    this.workRoot = options.workRoot ?? tmpdir()
    this.id = `landmark-zones(${options.faces.id})`
  }

  async detectZones(frame: Readonly<{ width: number; height: number; rgb: Uint8Array }>): Promise<readonly Readonly<NormalizedBounds>[]> {
    if (frame.rgb.byteLength !== frame.width * frame.height * 3) throw new DomainError('RENDER_OUTPUT_INVALID', 'Landmark veto frame size does not match its pixels')
    const boxes = (await this.faces.detect(frame)).flatMap((box) => { const xyxy = toXYXY(box); return xyxy ? [xyxy] : [] })
    if (boxes.length === 0) return Object.freeze([])
    const directory = await mkdtemp(join(this.workRoot, 'apollo-landmark-veto-'))
    try {
      const png = await sharp(Buffer.from(frame.rgb.buffer, frame.rgb.byteOffset, frame.rgb.byteLength), { raw: { width: frame.width, height: frame.height, channels: 3 } }).png().toBuffer()
      await writeFile(join(directory, 'frame.png'), png)
      const analysis = await this.regressor.regress({
        framesDirectory: directory, frames: [{ id: 'f', file: 'frame.png' }],
        crops: boxes.map((boxXYXY, index) => ({ id: `c${index}`, frameId: 'f', boxXYXY })),
      })
      const zones: Readonly<NormalizedBounds>[] = []
      analysis.crops.forEach((crop, index) => {
        if (crop.status !== 'ok') return
        const zone = faceLandmarkZoneFromTensor(boxes[index]!, { width: frame.width, height: frame.height }, crop.rawOutput)
        if (!zone.ok) return
        const [x0, y0, x1, y1] = zone.zone.zoneXYXY
        zones.push(Object.freeze({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 }))
      })
      return Object.freeze(zones)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
}
