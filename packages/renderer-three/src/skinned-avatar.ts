/**
 * The skinned character, behind the same AvatarPlayer interface as the mannequin.
 *
 * Built by pipeline/avatar/build_avatar.py. A hidden tree of canonical joints is
 * posed exactly as the mannequin's is; DeformRig then turns those joints into
 * the matrices the skin needs.
 */

import {
  Group, LinearSRGBColorSpace, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, Object3D, Quaternion,
  SkinnedMesh, Texture, Vector3, type Material,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  FACE_CHANNELS, IDENTITY, JOINTS, NEUTRAL_FACE, TIP_SITES, faceWeight, type FacePose, type Pose,
} from '@signflow/motion-format';
import type { AvatarPlayer } from './avatar-player.js';
import { DeformRig, type AvatarRest, type JointFrame } from './deform.js';

/** Surface detail the GLB does not carry: skin relief, wet eyes, soft cloth. */
function finishMaterial(material: Material): Material {
  if (!(material instanceof MeshStandardMaterial)) return material;
  if (material.map) material.map.anisotropy = 8;
  if (material.name === 'skin') {
    const skin = new MeshPhysicalMaterial();
    MeshStandardMaterial.prototype.copy.call(skin, material);
    // The skin texture's own darks are its creases, so it doubles as its relief
    // map. This is what makes knuckles and palm lines catch the light.
    const relief: Texture = material.map!.clone();
    relief.colorSpace = LinearSRGBColorSpace;
    relief.needsUpdate = true;
    skin.bumpMap = relief;
    skin.bumpScale = 1.6;
    skin.roughness = 0.56;
    skin.sheen = 0.35;
    skin.sheenRoughness = 0.5;
    skin.sheenColor.set('#ff8a66');
    return skin;
  }
  if (material.name === 'hair') {
    // Let multisampling soften the strand edges; a hard cutoff saws the hairline.
    material.alphaToCoverage = true;
    material.alphaTest = 0.2;
  }
  return material;
}

const EYE_CHANNELS = FACE_CHANNELS.filter((c) => c.startsWith('eye'));

/** Seconds between idle blinks, uneven so they do not read as a metronome. */
const BLINK_GAPS = [3.4, 5.1, 2.7, 4.4, 6.0, 3.9] as const;
const BLINK_CYCLE = BLINK_GAPS.reduce((a, b) => a + b, 0);

/** How closed an idle eye is at a time: a fast close and a slower open. */
export function idleBlink(seconds: number): number {
  let t = seconds % BLINK_CYCLE;
  for (const gap of BLINK_GAPS) {
    if (t < gap) {
      const since = t - (gap - 0.26);
      if (since <= 0) return 0;
      return since < 0.08 ? since / 0.08 : 1 - (since - 0.08) / 0.18;
    }
    t -= gap;
  }
  return 0;
}

export class SkinnedAvatarPlayer implements AvatarPlayer {
  readonly root = new Group();
  private readonly joints = new Map<string, Object3D>();
  private readonly frames = new Map<string, JointFrame>();
  private readonly morphs: Array<{ mesh: Mesh; slots: Array<[number, (typeof FACE_CHANNELS)[number]]> }> = [];
  private readonly rig: DeformRig;
  private readonly toRoot = new Quaternion();

  constructor(private readonly scene: Object3D) {
    this.root.name = 'signflow-avatar';
    const skeleton = new Group();
    for (const joint of JOINTS) {
      const node = new Object3D();
      node.position.set(...joint.offset);
      this.joints.set(joint.name, node);
      (joint.parent < 0 ? skeleton : this.joints.get(JOINTS[joint.parent]!.name)!).add(node);
    }
    for (const tip of TIP_SITES) {
      const node = new Object3D();
      node.position.set(...tip.offset);
      this.joints.set(tip.name, node);
      this.joints.get(tip.joint)!.add(node);
    }
    for (const name of this.joints.keys()) {
      this.frames.set(name, { position: new Vector3(), rotation: new Quaternion() });
    }
    this.root.add(skeleton, scene);

    const bones = new Map<string, Object3D>();
    const finished = new Map<Material, Material>();
    scene.traverse((node) => {
      if (!(node instanceof SkinnedMesh)) return;
      node.castShadow = !/^(brows|lashes|eyes|teeth|tongue)$/.test(node.name);
      node.receiveShadow = true;
      // Bounds are computed at rest; a raised arm would otherwise be culled.
      node.frustumCulled = false;
      for (const bone of node.skeleton.bones) bones.set(bone.name, bone);
      const source = node.material as Material;
      if (!finished.has(source)) finished.set(source, finishMaterial(source));
      node.material = finished.get(source)!;
      const names = node.morphTargetDictionary;
      if (names && node.morphTargetInfluences?.length) {
        this.morphs.push({
          mesh: node,
          slots: FACE_CHANNELS.flatMap((c) => (names[c] === undefined ? [] : [[names[c], c] as [number, typeof c]])),
        });
      }
    });

    const rest = scene.userData.rest as AvatarRest | undefined;
    if (!rest) throw new Error('avatar GLB has no rest directions; rebuild it with pipeline/avatar/build_avatar.py');
    this.rig = new DeformRig([...bones].map(([name, node]) => ({ name, node })), rest);
    this.applyPose({});
  }

  applyPose(pose: Pose): void {
    for (const joint of JOINTS) {
      const q = pose[joint.name] ?? IDENTITY;
      this.joints.get(joint.name)!.quaternion.set(q[0], q[1], q[2], q[3]);
    }
    // Frames in the root's own space, so the avatar can be placed anywhere.
    this.root.updateWorldMatrix(true, true);
    this.root.getWorldQuaternion(this.toRoot).invert();
    for (const [name, node] of this.joints) {
      const frame = this.frames.get(name)!;
      this.root.worldToLocal(frame.position.setFromMatrixPosition(node.matrixWorld));
      node.getWorldQuaternion(frame.rotation).premultiply(this.toRoot);
    }
    this.rig.update(this.frames);
  }

  /** Seconds, for idle blinking. Leave at zero for a still, repeatable face. */
  idleTime = 0;

  applyFace(face: FacePose = NEUTRAL_FACE): void {
    // Eyes are grammar. Idle blinks happen only while no marker is using them.
    const eyesBusy = EYE_CHANNELS.some((c) => faceWeight(face, c) > 0.02);
    const blink = eyesBusy ? 0 : idleBlink(this.idleTime);
    for (const { mesh, slots } of this.morphs) {
      for (const [slot, channel] of slots) {
        mesh.morphTargetInfluences![slot] = Math.min(1, Math.max(
          0, faceWeight(face, channel), channel.startsWith('eyeBlink') ? blink : 0));
      }
    }
  }

  dispose(): void {
    this.scene.traverse((node) => {
      if (!(node instanceof SkinnedMesh)) return;
      node.geometry.dispose();
      node.skeleton.dispose();
      const material = node.material as MeshStandardMaterial;
      for (const map of [material.map, material.bumpMap, material.normalMap]) map?.dispose();
      material.dispose();
    });
  }
}

export async function loadSkinnedAvatar(url: string): Promise<SkinnedAvatarPlayer> {
  const gltf = await new GLTFLoader().loadAsync(url);
  return new SkinnedAvatarPlayer(gltf.scene);
}
