/**
 * Contact sheet: many poses of the avatar in one image. Development only.
 *
 * Driven by tools/contact-sheet.mjs. Each job is `subject@view`, where subject is
 *   sign:HELLO  sign:HELLO:0.4   a sign, at a fraction of its duration
 *   letter:F                     a fingerspelled letter
 *   face:yes_no_question         a facial marker over the resting pose
 *   rest
 * and view is a key of VIEWS.
 */
import { createRoot } from 'react-dom/client';
import { useEffect } from 'react';
import { Canvas, useThree } from '@react-three/fiber';
import { PerspectiveCamera } from 'three';
import { createAvatarPlayer, loadSkinnedAvatar } from '@signflow/renderer-three';
import { applyHandshape, ASL_LETTERS, compileHandshape, NMM_SPECS, planSign, REST_POSTURE, samplePlan, SPELLING_POSTURE,
 } from '@signflow/engine';
import type { FacePose, Pose } from '@signflow/motion-format';
import { Studio } from '../src/components/Studio';

const VIEWS: Record<string, { from: [number, number, number]; to: [number, number, number]; fov: number }> = {
  close: { from: [0, 1.45, 1.35], to: [-0.02, 1.40, 0.05], fov: 34 },
  full: { from: [0, 1.40, 1.74], to: [-0.02, 1.40, 0.05], fov: 36 },
  body: { from: [0, 1.1, 4.2], to: [0, 0.85, 0], fov: 30 },
  side: { from: [-1.6, 1.4, 0.5], to: [0, 1.4, 0.05], fov: 36 },
  left: { from: [1.2, 1.45, 1.2], to: [0, 1.4, 0.05], fov: 36 },
  face: { from: [0.05, 1.6, 0.75], to: [0, 1.595, 0], fov: 24 },
  hand: { from: [-0.17, 1.5, 0.95], to: [-0.2, 1.5, 0.2], fov: 20 },
  palm: { from: [-0.24, 1.36, 1.0], to: [-0.24, 1.36, 0.2], fov: 15 },
  under: { from: [-0.5, 1.15, 0.85], to: [-0.24, 1.36, 0.2], fov: 15 },
  armpit: { from: [-0.2, 1.4, 1.3], to: [-0.13, 1.3, 0], fov: 14 },
  handside: { from: [-0.9, 1.55, 0.6], to: [-0.2, 1.5, 0.2], fov: 20 },
};

const query = new URLSearchParams(location.search);
const width = Number(query.get('w') ?? 320);
const height = Number(query.get('h') ?? 360);
const jobs = JSON.parse(query.get('jobs') ?? '["rest@full"]') as string[];
const columns = Number(query.get('cols') ?? 4);

function subject(text: string): { pose: Pose; face: FacePose } {
  const [kind, id = '', at = '0.5'] = text.split(':');
  if (kind === 'face') {
    const marker = (NMM_SPECS as Record<string, { face?: FacePose }>)[id];
    return { pose: REST_POSTURE, face: marker?.face ?? { [id]: 1 } };
  }
  if (kind === 'letter') {
    const spec = ASL_LETTERS[id];
    if (!spec) throw new Error(`no letter "${id}"`);
    return { pose: applyHandshape(SPELLING_POSTURE, compileHandshape(spec)), face: {} };
  }
  if (kind === 'sign') {
    const { plan, prepared, sequence } = planSign(id);
    const segment = plan.segments[0]!;
    const t = segment.strokeStartMs + (segment.strokeEndMs - segment.strokeStartMs) * Number(at);
    return samplePlan(plan, prepared, sequence, t);
  }
  return { pose: REST_POSTURE, face: {} };
}

function Shooter() {
  const { gl, scene } = useThree();
  useEffect(() => {
    void (async () => {
      const player = query.has('mannequin') ? createAvatarPlayer() : await loadSkinnedAvatar(query.get('glb') ?? '/avatar/signer.glb');
      scene.add(player.root);
      await new Promise((r) => setTimeout(r, 400)); // the environment map bakes on its first frame
      const out = document.getElementById('out')!;
      out.style.gridTemplateColumns = `repeat(${columns}, ${width}px)`;
      for (const job of jobs) {
        const [what = 'rest', viewName = 'full'] = job.split('@');
        const view = VIEWS[viewName]!;
        const camera = new PerspectiveCamera(view.fov, width / height, 0.05, 40);
        camera.position.set(...view.from);
        camera.lookAt(...view.to);
        const figure = document.createElement('figure');
        const caption = document.createElement('figcaption');
        caption.textContent = job;
        try {
          const { pose, face } = subject(what);
          player.applyPose(pose);
          player.applyFace(face);
          gl.render(scene, camera);
        } catch (error) {
          console.error(job, error);
        }
        const copy = document.createElement('canvas');
        copy.width = gl.domElement.width;
        copy.height = gl.domElement.height;
        copy.style.width = `${width}px`;
        copy.getContext('2d')!.drawImage(gl.domElement, 0, 0);
        figure.append(copy, caption);
        out.append(figure);
      }
      (window as unknown as { done: boolean }).done = true;
    })();
  }, [gl, scene]);
  return <Studio />;
}

const stage = document.getElementById('stage')!;
stage.style.width = `${width}px`;
stage.style.height = `${height}px`;
createRoot(stage).render(
  <Canvas shadows="soft" dpr={Number(query.get('dpr') ?? 1)} gl={{ antialias: true, preserveDrawingBuffer: true }}><Shooter /></Canvas>,
);
