/**
 * Keeping the thumb out of the rest of the hand.
 *
 * Handshapes are solved on bones, which have no thickness. As bones they are
 * right -- the letter tests hold them to it -- but a thumb "across the palm"
 * runs 3 to 15mm in front of the wrist plane where palm skin is at 15, and an F
 * brings two fingertip ENDS to the same point. On flesh that is a thumb inside a
 * palm and two fingertips occupying each other.
 *
 * This moves the drawn thumb the few millimetres to where flesh would stop it.
 * It works in the hand's own frame, mirrored so both hands look like the right:
 * +X toward the thumb, +Y along the fingers, +Z out of the palm. Every rule
 * fades in and out, so nothing pops as a hand changes shape.
 */

import { Vector3 } from 'three';

/** Palm skin, and the thumb's and fingers' half-thickness, in metres. */
export const PALM_Z = 0.015;
export const THUMB_RADIUS = 0.009;
export const FINGER_RADIUS = 0.0078;

const smoothstep = (a: number, b: number, v: number): number => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function closestOnSegment(p: Vector3, a: Vector3, b: Vector3): Vector3 {
  const ab = b.clone().sub(a);
  const t = Math.min(1, Math.max(0, p.clone().sub(a).dot(ab) / Math.max(ab.lengthSq(), 1e-12)));
  return a.clone().addScaledVector(ab, t);
}

export interface ThumbPlacement {
  /** Base, knuckle, last joint and tip. The base never moves. */
  readonly points: readonly [Vector3, Vector3, Vector3, Vector3];
  /** Which way the pad faces, at the last joint. Not normalised. */
  readonly pad: Vector3;
}

/**
 * @param thumb   base, knuckle, last joint, tip
 * @param fingers for each finger: knuckle, middle joint, last joint, tip
 */
export function placeThumb(
  thumb: readonly Vector3[], fingers: ReadonlyArray<readonly Vector3[]>,
): ThumbPlacement {
  const points = thumb.map((p) => p.clone()) as [Vector3, Vector3, Vector3, Vector3];
  const [, knuckle, last, tip] = points;

  // In front of the palm, wherever the palm is behind it.
  for (const p of [knuckle, last, tip]) {
    const over = (1 - smoothstep(0.026, 0.044, p.x)) * smoothstep(-0.055, -0.042, p.x)
      * smoothstep(0, 0.02, p.y) * (1 - smoothstep(0.085, 0.105, p.y));
    const depth = PALM_Z + THUMB_RADIUS - p.z;
    if (depth > 0) p.z += depth * over;
  }

  // In front of a folded finger it was meant to be in front of (S), but not
  // dragged out from behind one it is meant to be tucked under (M, N, E).
  // A pinching thumb is left alone here; the pinch rule below places it.
  const pinching = fingers.map((f) => 1 - smoothstep(0.009, 0.03, thumb[3]!.distanceTo(f[3]!)));
  const free = 1 - Math.max(...pinching);
  const gap = THUMB_RADIUS + FINGER_RADIUS;
  for (const p of [last, tip]) {
    let lift = 0;
    for (const finger of fingers) {
      for (let i = 0; i < 3; i++) {
        const c = closestOnSegment(p, finger[i]!, finger[i + 1]!);
        const aside = Math.hypot(p.x - c.x, p.y - c.y);
        if (aside >= gap) continue;
        const inFront = smoothstep(c.z - 0.012, c.z - 0.006, p.z);
        lift = Math.max(lift, (c.z + Math.sqrt(gap * gap - aside * aside) - p.z) * inFront);
      }
    }
    p.z += lift * free;
  }
  // The knuckle follows part way, so the lift bends the thumb rather than kinks it.
  knuckle.z += Math.max(0, last.z - thumb[2]!.z - 0.012) * 0.4;

  // By default the pad faces the inside of the hand.
  const pad = new Vector3(-0.008, 0.066, -0.012).sub(last);

  // A pinch: pads meet, not ends. The thumb backs off to its own side.
  for (const [i, finger] of fingers.entries()) {
    const end = finger[3]!;
    const near = pinching[i]!;
    if (near <= 0) continue;
    const fingerMid = finger[2]!.clone().add(end).multiplyScalar(0.5);
    const thumbMid = thumb[2]!.clone().add(thumb[3]!).multiplyScalar(0.5);
    const along = thumb[3]!.clone().sub(thumb[2]!).normalize();
    const away = thumbMid.sub(fingerMid);
    away.addScaledVector(along, -away.dot(along));
    if (away.lengthSq() < 1e-8) continue;
    away.normalize();
    const apart = tip.clone().sub(end).dot(away);
    const push = Math.max(0, 0.0125 - apart) * near;
    tip.addScaledVector(away, push);
    last.addScaledVector(away, push * 0.6);
    pad.lerp(away.clone().multiplyScalar(-0.06), near);
  }

  return { points, pad };
}
