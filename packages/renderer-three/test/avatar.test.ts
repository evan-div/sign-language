import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Object3D, Quaternion, Vector3 } from 'three';
import {
  FACE_CHANNELS, JOINTS, jointPosition, jointRotation, solveFK, tipPosition, TIP_SITES, type Pose,
} from '@signflow/motion-format';
import {
  ASL_LETTERS, applyHandshape, compileHandshape, planSign, REST_POSTURE, samplePlan, SPELLING_POSTURE,
} from '@signflow/engine';
import { DeformRig, elbowHinge, SIDES, twistAngle, type AvatarRest, type JointFrame } from '../src/deform.js';
import { FINGER_RADIUS, PALM_Z, placeThumb, THUMB_RADIUS } from '../src/thumb.js';
import { idleBlink } from '../src/skinned-avatar.js';

const file = readFileSync(new URL('../../../apps/web/public/avatar/signer.glb', import.meta.url));
const gltf = JSON.parse(file.subarray(20, 20 + file.readUInt32LE(12)).toString()) as {
  nodes: Array<{ name: string }>;
  skins: Array<{ joints: number[] }>;
  meshes: Array<{ name: string; extras?: { targetNames: string[] } }>;
  scenes: Array<{ extras: { rest: AvatarRest } }>;
};
const rest = gltf.scenes[0]!.extras.rest;
const boneNames = gltf.skins[0]!.joints.map((i) => gltf.nodes[i]!.name);

function framesOf(pose: Pose): Map<string, JointFrame> {
  const solved = solveFK(pose);
  const frames = new Map<string, JointFrame>();
  for (const { name } of JOINTS) {
    frames.set(name, {
      position: new Vector3(...jointPosition(solved, name)),
      rotation: new Quaternion(...jointRotation(solved, name)),
    });
  }
  for (const { name } of TIP_SITES) {
    frames.set(name, { position: new Vector3(...tipPosition(solved, name)), rotation: new Quaternion() });
  }
  return frames;
}

function rigged(pose: Pose) {
  const bones = new Map(boneNames.map((name) => [name, new Object3D()]));
  const rig = new DeformRig([...bones].map(([name, node]) => ({ name, node })), rest);
  const frames = framesOf(pose);
  rig.update(frames);
  return { bones, frames };
}

const SIGNS = ['HELLO', 'MOTHER', 'FATHER', 'THANK-YOU', 'HELP', 'LOVE', 'EAT', 'WANT', 'HOUSE', 'NAME'];
const poses: Array<[string, Pose]> = [['rest', REST_POSTURE], ['bind', {}]];
for (const id of SIGNS) {
  const { plan, prepared, sequence } = planSign(id);
  for (const at of [0.1, 0.3, 0.5, 0.7]) {
    poses.push([`${id}@${at}`, samplePlan(plan, prepared, sequence, plan.durationMs * at).pose]);
  }
}

describe('the avatar file', () => {
  it('has a blendshape for every face channel, on every part of the face', () => {
    const faces = gltf.meshes.filter((m) => m.extras?.targetNames);
    expect(faces.map((m) => m.name)).toEqual(
      expect.arrayContaining(['skin_head', 'brows', 'lashes', 'eyes', 'teeth', 'tongue']));
    for (const mesh of faces) expect(mesh.extras!.targetNames).toEqual([...FACE_CHANNELS]);
  });

  it('has a bone for every joint of both hands', () => {
    for (const { name } of JOINTS) {
      if (/(index|middle|ring|pinky|thumb)[123]$|_wrist$/.test(name)) expect(boneNames).toContain(name);
    }
  });
});

describe('skin follows the skeleton signs were solved on', () => {
  it.each(poses)('%s: every bone is placed, and arms end exactly on the joints', (_, pose) => {
    const { bones, frames } = rigged(pose);
    for (const [name, node] of bones) {
      expect(node.matrix.elements.every(Number.isFinite), name).toBe(true);
      expect(node.matrixAutoUpdate, name).toBe(false);
    }
    for (const side of SIDES) {
      const r = rest[side];
      const elbow = new Vector3(...r.upper).multiplyScalar(r.upperLength).applyMatrix4(bones.get(`${side}_upper_b`)!.matrix);
      expect(elbow.distanceTo(frames.get(`${side}_elbow`)!.position)).toBeLessThan(1e-4);
      const wrist = frames.get(`${side}_wrist`)!.position;
      const length = wrist.distanceTo(frames.get(`${side}_elbow`)!.position);
      for (const bone of ['fore_a', 'fore_b']) {
        const end = new Vector3(...r.fore).multiplyScalar(length).applyMatrix4(bones.get(`${side}_${bone}`)!.matrix);
        expect(end.distanceTo(wrist), bone).toBeLessThan(1e-4);
      }
      for (const joint of ['wrist', 'index3', 'pinky3']) {
        const at = new Vector3().setFromMatrixPosition(bones.get(`${side}_${joint}`)!.matrix);
        expect(at.distanceTo(frames.get(`${side}_${joint}`)!.position), joint).toBeLessThan(1e-6);
      }
    }
  });
});

describe('arm twist', () => {
  it('reads a signed twist about an axis', () => {
    const axis = new Vector3(0, 1, 0);
    for (const angle of [-2.5, -0.4, 0, 1.2, 3]) {
      expect(twistAngle(new Quaternion().setFromAxisAngle(axis, angle), axis)).toBeCloseTo(angle, 6);
      expect(twistAngle(new Quaternion().setFromAxisAngle(axis, angle + 2 * Math.PI), axis)).toBeCloseTo(angle, 6);
    }
  });

  it('keeps the elbow hinge steady as the arm straightens', () => {
    const upper = new Vector3(0, -1, 0);
    let previous: Vector3 | null = null;
    for (let bend = 1.6; bend >= 0; bend -= 0.05) {
      const fore = new Vector3(-0.2 * Math.sin(bend), -Math.cos(bend), Math.sin(bend)).normalize();
      const hinge = elbowHinge(upper, fore, 'right');
      expect(hinge.length()).toBeCloseTo(1, 6);
      expect(Math.abs(hinge.dot(upper))).toBeLessThan(1e-6);
      if (previous) expect(hinge.angleTo(previous)).toBeLessThan(0.15);
      previous = hinge;
    }
  });
});

describe('the thumb is not inside the hand', () => {
  /** A letter's thumb and fingers in the right hand's own frame. */
  function hand(letter: string) {
    const { right_wrist: _wrist, ...fingers } = compileHandshape(ASL_LETTERS[letter]!);
    const frames = framesOf(fingers);
    const wrist = frames.get('right_wrist')!.position;
    const chain = (f: string) => [`${f}1`, `${f}2`, `${f}3`, `${f}_tip`]
      .map((j) => frames.get(`right_${j}`)!.position.clone().sub(wrist));
    return { thumb: chain('thumb'), fingers: ['index', 'middle', 'ring', 'pinky'].map(chain) };
  }

  it.each(['B', 'S', 'M', 'N', 'U', 'V', 'X'])('%s lays it on the palm, not in it', (letter) => {
    const { thumb, fingers } = hand(letter);
    expect(Math.min(thumb[1]!.z, thumb[2]!.z)).toBeLessThan(PALM_Z); // the problem being solved
    const { points } = placeThumb(thumb, fingers);
    for (const p of [points[1], points[2]]) expect(p.z).toBeGreaterThan(PALM_Z + THUMB_RADIUS - 0.002);
  });

  it('S clamps it in front of the folded fingers', () => {
    const { thumb, fingers } = hand('S');
    const { points } = placeThumb(thumb, fingers);
    expect(points[2].z).toBeGreaterThan(thumb[2]!.z + 0.01);
  });

  // M's thumb is under the ring finger and N's under the middle: the tip shows in
  // the gap beside that finger, and must not ride over it as S does.
  it.each([['M', 2], ['N', 1]] as const)('%s leaves it under the finger folded over it', (letter, over) => {
    const { thumb, fingers } = hand(letter);
    const { points } = placeThumb(thumb, fingers);
    const cover = Math.max(fingers[over]![1]!.z, fingers[over]![2]!.z);
    expect(points[2].z).toBeLessThan(cover - FINGER_RADIUS);
    expect(points[3].z).toBeLessThan(cover);
  });

  it('F brings the pads together instead of one through the other', () => {
    const { thumb, fingers } = hand('F');
    expect(thumb[3]!.distanceTo(fingers[0]![3]!)).toBeLessThan(0.006);
    const gap = placeThumb(thumb, fingers).points[3].distanceTo(fingers[0]![3]!);
    expect(gap).toBeGreaterThan(0.009);
    expect(gap).toBeLessThan(0.018);
  });

  it.each(['A', 'L', 'Y'])('%s, already clear, barely moves', (letter) => {
    const { thumb, fingers } = hand(letter);
    placeThumb(thumb, fingers).points.forEach((p, i) => expect(p.distanceTo(thumb[i]!)).toBeLessThan(0.004));
  });

  it('never jumps between neighbouring handshapes', () => {
    const letters = Object.keys(ASL_LETTERS);
    const posed = letters.map((l) => applyHandshape(SPELLING_POSTURE, compileHandshape(ASL_LETTERS[l]!)));
    expect(posed.length).toBe(26);
    const { thumb, fingers } = hand('S');
    const base = placeThumb(thumb, fingers).points[3];
    const nudged = placeThumb(thumb.map((p) => p.clone().add(new Vector3(0.0003, 0, 0))), fingers).points[3];
    expect(nudged.distanceTo(base)).toBeLessThan(0.003);
  });
});

describe('idle blinking', () => {
  it('is brief, complete, and mostly open', () => {
    const samples = Array.from({ length: 6000 }, (_, i) => idleBlink(i / 100));
    expect(Math.max(...samples)).toBeGreaterThan(0.85);
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(0);
    expect(samples.filter((v) => v > 0).length / samples.length).toBeLessThan(0.1);
  });
});
