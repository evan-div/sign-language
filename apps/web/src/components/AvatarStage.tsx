import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import { createAvatarPlayer, loadSkinnedAvatar, type AvatarPlayer } from '@signflow/renderer-three';
import { Studio } from './Studio';
import {
  samplePlan, type ASLPlan, type PlaybackClock, type Prepared, type Sequence,
} from '@signflow/engine';

/** Chest-up and front-on. The primary reading view; orbit is a departure from it. */
export const DEFAULT_CAMERA = {
  position: [0, 1.40, 1.74] as const,
  /**
   * Framed on the signing space, not on the middle of the torso.
   *
   * The extremes are what set this, and they moved when the vocabulary did.
   * A five-hand with its thumb at the forehead puts its fingertips at y=1.76,
   * and ABOVE_HEAD reaches 1.94; a flat hand at the waist drops to about 0.85.
   * At the earlier framing (target 1.32, 34 degrees) the top of that range was
   * cut off -- FATHER lost its fingers off the top of the frame. This holds
   * roughly 0.84 to 1.97, which covers both ends with a little room.
   */
  target: [-0.02, 1.40, 0.05] as const,
  fov: 36,
};

const AVATAR_URL = `${import.meta.env.BASE_URL}avatar/signer.glb`;

/**
 * The skinned signer, or the procedural mannequin if its file cannot be loaded.
 * Signing legibly on a stand-in beats an empty stage.
 */
function useAvatar(): AvatarPlayer | null {
  const [player, setPlayer] = useState<AvatarPlayer | null>(null);
  useEffect(() => {
    let live = true;
    let current: AvatarPlayer | null = null;
    const show = (next: AvatarPlayer) => {
      if (!live) return next.dispose();
      current = next;
      setPlayer(next);
    };
    loadSkinnedAvatar(AVATAR_URL).then(show, (error: unknown) => {
      console.warn('Avatar failed to load; using the mannequin.', error);
      show(createAvatarPlayer());
    });
    return () => {
      live = false;
      current?.dispose();
    };
  }, []);
  return player;
}

interface RigProps {
  plan: ASLPlan;
  prepared: readonly Prepared[];
  sequence: Sequence;
  clock: PlaybackClock;
  onTime: (timeMs: number) => void;
}

/**
 * Drives the avatar every frame.
 *
 * Pose data deliberately never touches React state: reconciling 55 bones at
 * 60Hz would dominate the frame budget. React hears about time only at UI rate,
 * through `onTime`, and only to move the scrub handle and highlight a letter.
 */
function Rig({ plan, prepared, sequence, clock, onTime }: RigProps) {
  const player = useAvatar();
  const lastReport = useRef(0);

  useFrame((state, delta) => {
    // Hold the clock while the avatar loads, so no sign plays to an empty stage.
    if (!player) return;
    const timeMs = clock.tick(delta * 1000);
    const { pose, face } = samplePlan(plan, prepared, sequence, timeMs);
    player.applyPose(pose);
    player.idleTime = state.clock.elapsedTime;
    player.applyFace(face);

    // Throttle the React-facing update to roughly 20Hz.
    const now = performance.now();
    if (now - lastReport.current > 50) {
      lastReport.current = now;
      onTime(timeMs);
    }
  });

  return player ? <primitive object={player.root} /> : null;
}

function CameraRig({ resetSignal }: { resetSignal: number }) {
  const controls = useRef<ComponentRef<typeof OrbitControls>>(null);
  const { camera } = useThree();

  useEffect(() => {
    camera.position.set(...DEFAULT_CAMERA.position);
    controls.current?.target.set(...DEFAULT_CAMERA.target);
    controls.current?.update();
  }, [resetSignal, camera]);

  return (
    <OrbitControls
      ref={controls}
      target={[...DEFAULT_CAMERA.target]}
      enablePan={false}
      minDistance={0.45}
      maxDistance={2.4}
      // Clamped so the avatar cannot be orbited to where the hands stop reading.
      minPolarAngle={Math.PI * 0.22}
      maxPolarAngle={Math.PI * 0.72}
      minAzimuthAngle={-Math.PI * 0.42}
      maxAzimuthAngle={Math.PI * 0.42}
      enableDamping
      dampingFactor={0.08}
    />
  );
}

interface AvatarStageProps {
  plan: ASLPlan;
  prepared: readonly Prepared[];
  sequence: Sequence;
  clock: PlaybackClock;
  onTime: (timeMs: number) => void;
  resetSignal: number;
}

export function AvatarStage({ plan, prepared, sequence, clock, onTime, resetSignal }: AvatarStageProps) {
  return (
    <Canvas
      className="stage"
      shadows="soft"
      dpr={[1, 2]}
      camera={{ position: [...DEFAULT_CAMERA.position], fov: DEFAULT_CAMERA.fov, near: 0.05, far: 40 }}
      gl={{ antialias: true }}
    >
      <Studio />
      <Rig plan={plan} prepared={prepared} sequence={sequence} clock={clock} onTime={onTime} />
      <CameraRig resetSignal={resetSignal} />
    </Canvas>
  );
}
