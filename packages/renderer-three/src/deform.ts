/**
 * Canonical joints -> the bones a skinned mesh actually deforms with.
 *
 * The engine's arm poses are solved for where the wrist lands. The TWIST of the
 * upper arm and forearm about their own axes is whatever the solver happened to
 * leave, because on a mannequin of capsules it is invisible. On skin it is not:
 * applied literally, sleeves wring like a towel and elbows crease on the side.
 *
 * So the skin does not copy joint rotations for the arms. It reads joint
 * POSITIONS, which are the part the engine means, and works out the twist a
 * real arm would have: the elbow's crease lies in the plane of the bend, and
 * the forearm turns progressively from elbow to wrist to meet the hand. The
 * thumb is treated the same way, with its pad kept facing the palm.
 *
 * No joint moves, so no contact a sign was solved for shifts -- except the
 * thumb's, by the few millimetres it takes to keep it out of the palm (thumb.ts).
 */

import { Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import { placeThumb } from './thumb.js';

type Vec = readonly [number, number, number];
export type Side = 'left' | 'right';
export const SIDES: readonly Side[] = ['left', 'right'];

/** Rest directions of the mesh, written into the GLB by build_avatar.py. */
export interface ArmRest {
  readonly upper: Vec;
  readonly fore: Vec;
  readonly hinge: Vec;
  /** Where the shoulder is drawn, relative to the joint, and the arm's length from there. */
  readonly shoulder: Vec;
  readonly upperLength: number;
  /** Rows of the rotation carrying the mesh's rest hand onto the canonical hand. */
  readonly hand: readonly [Vec, Vec, Vec];
}
export type AvatarRest = Readonly<Record<Side, ArmRest>>;

export interface JointFrame {
  readonly position: Vector3;
  readonly rotation: Quaternion;
}
export type JointFrames = ReadonlyMap<string, JointFrame>;

/** Which way the elbow bends when it is too straight to tell: forward, a little inward. */
const FORWARD = new Vector3(0, 0, 1);
/** Thumb bones are stored lying along their own Y. */
const BONE_AXIS = new Vector3(0, 1, 0);
/** Share of the forearm's total twist carried by its two bones. */
const FOREARM_TWIST = { a: 0.2, b: 0.68 } as const;
/** How much of the upper arm's swing the shoulder cap takes. */
const DELTOID_FOLLOW = 0.4;

/** Rotation whose Y is `y` and whose X is as close to `x` as it can be. */
export function frameQuat(y: Vector3, x: Vector3, out = new Quaternion()): Quaternion {
  const yy = y.clone().normalize();
  const xx = x.clone().addScaledVector(yy, -x.dot(yy)).normalize();
  const zz = new Vector3().crossVectors(xx, yy);
  return out.setFromRotationMatrix(new Matrix4().makeBasis(xx, yy, zz));
}

/** Signed angle of a rotation about an axis, in (-pi, pi]. */
export function twistAngle(q: Quaternion, axis: Vector3): number {
  const along = q.x * axis.x + q.y * axis.y + q.z * axis.z;
  const angle = 2 * Math.atan2(along, q.w);
  return angle > Math.PI ? angle - 2 * Math.PI : angle <= -Math.PI ? angle + 2 * Math.PI : angle;
}

/**
 * The elbow's hinge axis for an arm, perpendicular to the upper arm.
 *
 * The bend defines it when there is one. As the arm straightens the bend stops
 * meaning anything, so it fades into the anatomical default instead of spinning
 * on whatever noise is left.
 */
export function elbowHinge(upper: Vector3, fore: Vector3, side: Side): Vector3 {
  const bend = new Vector3().crossVectors(upper, fore);
  const forward = FORWARD.clone();
  forward.x = side === 'right' ? 0.35 : -0.35;
  const fallback = new Vector3().crossVectors(upper, forward);
  if (fallback.lengthSq() < 1e-6) fallback.set(-1, 0, 0);
  fallback.normalize();
  const certainty = Math.min(1, bend.length() / 0.5);
  if (bend.lengthSq() > 1e-9) bend.normalize();
  const blended = bend.multiplyScalar(certainty * certainty).addScaledVector(fallback, (1 - certainty) ** 2 + 1e-3);
  return blended.addScaledVector(upper, -blended.dot(upper)).normalize();
}

export interface DeformBone {
  readonly name: string;
  readonly node: Object3D;
}

export class DeformRig {
  private readonly bones = new Map<string, Object3D>();
  private readonly rest: Record<Side, {
    upper: Vector3; shoulder: Vector3; upperLength: number; upperFrame: Quaternion; foreFrame: Quaternion; hand: Quaternion;
  }>;

  constructor(bones: Iterable<DeformBone>, rest: AvatarRest) {
    for (const { name, node } of bones) {
      node.matrixAutoUpdate = false;
      this.bones.set(name, node);
    }
    const read = (side: Side) => {
      const r = rest[side];
      const upper = new Vector3(...r.upper);
      const hinge = new Vector3(...r.hinge);
      const [a, b, c] = r.hand;
      return {
        upper,
        shoulder: new Vector3(...r.shoulder),
        upperLength: r.upperLength,
        upperFrame: frameQuat(upper, hinge).invert(),
        foreFrame: frameQuat(new Vector3(...r.fore), hinge).invert(),
        hand: new Quaternion().setFromRotationMatrix(new Matrix4().set(
          a[0], a[1], a[2], 0, b[0], b[1], b[2], 0, c[0], c[1], c[2], 0, 0, 0, 0, 1)),
      };
    };
    this.rest = { left: read('left'), right: read('right') };
  }

  private readonly one = new Vector3(1, 1, 1);
  private readonly scratch = new Matrix4();

  private place(name: string, position: Vector3, rotation: Quaternion, axis?: Vector3, stretch = 1): void {
    const node = this.bones.get(name);
    if (!node) return;
    node.matrix.compose(position, rotation, this.one);
    if (axis) {
      // I + (k - 1) a aT: a stretch along one axis, applied before the rotation.
      const { x, y, z } = axis;
      const k = stretch - 1;
      node.matrix.multiply(this.scratch.set(
        1 + k * x * x, k * x * y, k * x * z, 0,
        k * x * y, 1 + k * y * y, k * y * z, 0,
        k * x * z, k * y * z, 1 + k * z * z, 0,
        0, 0, 0, 1));
    }
    node.matrixWorldNeedsUpdate = true;
  }

  /** Place every bone for a posed skeleton. Frames are in the avatar root's space. */
  update(frames: JointFrames): void {
    const at = (name: string): JointFrame => {
      const frame = frames.get(name);
      if (!frame) throw new Error(`skeleton has no joint "${name}"`);
      return frame;
    };

    // Everything not overridden below follows the joint of the same name.
    for (const name of this.bones.keys()) {
      const frame = frames.get(name);
      if (frame) this.place(name, frame.position, frame.rotation);
    }

    for (const side of SIDES) {
      const rest = this.rest[side];
      const collar = at(`${side}_collar`);
      const shoulder = rest.shoulder.clone().applyQuaternion(collar.rotation).add(at(`${side}_shoulder`).position);
      const elbow = at(`${side}_elbow`).position;
      const hand = at(`${side}_wrist`);
      const upper = elbow.clone().sub(shoulder).normalize();
      const fore = hand.position.clone().sub(elbow).normalize();
      const hinge = elbowHinge(upper, fore, side);

      // Rotations below are deltas from the mesh's rest pose.
      const upperFull = frameQuat(upper, hinge).multiply(rest.upperFrame);
      const upperSwing = new Quaternion().setFromUnitVectors(rest.upper, upper);
      // The drawn shoulder is not the joint, so its distance to the elbow varies
      // a little with the pose. Stretching along the bone keeps the elbow exact.
      const stretch = elbow.distanceTo(shoulder) / rest.upperLength;
      this.place(`${side}_deltoid`, shoulder, collar.rotation.clone().slerp(upperSwing, DELTOID_FOLLOW));
      this.place(`${side}_upper_a`, shoulder, upperSwing.slerp(upperFull, 0.55), rest.upper, stretch);
      this.place(`${side}_upper_b`, shoulder, upperFull, rest.upper, stretch);

      const foreFull = frameQuat(fore, hinge).multiply(rest.foreFrame);
      const handDelta = hand.rotation.clone().multiply(rest.hand);
      const twist = twistAngle(handDelta.multiply(foreFull.clone().invert()), fore);
      const turned = (share: number) =>
        new Quaternion().setFromAxisAngle(fore, twist * share).multiply(foreFull);
      this.place(`${side}_fore_a`, elbow, turned(FOREARM_TWIST.a));
      this.place(`${side}_fore_b`, elbow, turned(FOREARM_TWIST.b));

      // The palm: one bone per knuckle, all rigid with the wrist.
      for (const finger of ['index', 'middle', 'ring', 'pinky']) {
        this.place(`${side}_${finger}0`, hand.position, hand.rotation);
      }

      this.placeThumb(side, at);
    }
  }

  /** The thumb, moved clear of the palm and fingers, with its pad turned to face them. */
  private placeThumb(side: Side, at: (name: string) => JointFrame): void {
    const hand = at(`${side}_wrist`);
    const mirror = side === 'right' ? 1 : -1;
    const undo = hand.rotation.clone().invert();
    const toHand = (name: string) => {
      const p = at(name).position.clone().sub(hand.position).applyQuaternion(undo);
      p.x *= mirror;
      return p;
    };
    const chain = (finger: string) =>
      [`${finger}1`, `${finger}2`, `${finger}3`, `${finger}_tip`].map((j) => toHand(`${side}_${j}`));

    const solved = chain('thumb');
    const { points, pad } = placeThumb(solved, ['index', 'middle', 'ring', 'pinky'].map(chain));
    const toRoot = (v: Vector3) => v.clone().set(v.x * mirror, v.y, v.z).applyQuaternion(hand.rotation);
    const padWorld = toRoot(pad);
    for (let i = 0; i < 3; i++) {
      const along = toRoot(points[i + 1]!.clone().sub(points[i]!));
      const stretch = along.length() / solved[i + 1]!.distanceTo(solved[i]!);
      this.place(`${side}_thumb${i + 1}`, toRoot(points[i]!).add(hand.position),
        frameQuat(along, new Vector3().crossVectors(along, padWorld)), BONE_AXIS, stretch);
    }
  }
}
