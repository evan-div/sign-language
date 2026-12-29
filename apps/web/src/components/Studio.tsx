import { useMemo } from 'react';
import { BackSide, Color, ShaderMaterial } from 'three';
import { Environment, Lightformer } from '@react-three/drei';

/**
 * The room the signer stands in: a seamless studio backdrop and soft light.
 *
 * Everything here serves reading the hands. The backdrop is mid-dark and cool
 * so skin separates from it at any height, brightest behind the shoulders where
 * the signing space is, and has no detail to compete with a handshape. Built in
 * code: no HDR to download, and it works offline.
 */
function Backdrop() {
  const material = useMemo(() => new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      glow: { value: new Color('#5b7288') },
      wall: { value: new Color('#1b2430') },
      floor: { value: new Color('#11171f') },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform vec3 glow; uniform vec3 wall; uniform vec3 floor;
      varying vec3 vDir;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      void main() {
        vec3 d = normalize(vDir);
        // Falls off with height more than with heading, so orbiting stays lit.
        float behind = length(vec2(acos(clamp(-d.z / max(length(d.xz), 1e-4), -1.0, 1.0)) * 0.32, (d.y - 0.03) * 1.1));
        vec3 c = mix(glow, wall, smoothstep(0.0, 0.62, behind));
        c = mix(c, floor, smoothstep(-0.12, -0.5, d.y));
        // A gradient this slow bands on 8-bit displays without a little noise.
        c += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  }), []);
  return (
    <mesh position={[0, 1.35, 0]} material={material} renderOrder={-1} frustumCulled={false}>
      <sphereGeometry args={[12, 48, 32]} />
    </mesh>
  );
}

export function Studio() {
  return (
    <>
      <Backdrop />
      <Environment resolution={128} frames={1} environmentIntensity={0.5}>
        <color attach="background" args={['#2a323c']} />
        <Lightformer form="rect" intensity={3.2} color="#fff3e6" position={[3, 3, 4]} scale={[4, 4, 1]} target={[0, 1, 0]} />
        <Lightformer form="rect" intensity={1.4} color="#dbe8ff" position={[-4, 2, 3]} scale={[3, 5, 1]} target={[0, 1, 0]} />
        <Lightformer form="rect" intensity={1.8} color="#ffffff" position={[0, 6, 0]} scale={[6, 4, 1]} target={[0, 0, 0]} />
        <Lightformer form="rect" intensity={2.5} color="#a9c8ff" position={[0, 2, -5]} scale={[7, 2, 1]} target={[0, 1, 0]} />
      </Environment>
      {/* Key from the front-left. Its shadow is what shows a hand touching the body. */}
      <directionalLight
        position={[1.3, 2.9, 2.4]}
        intensity={1.7}
        color="#fff1e2"
        castShadow
        shadow-mapSize={[1024, 1024]}
        shadow-bias={-0.0003}
        shadow-normalBias={0.006}
        shadow-radius={5}
        shadow-camera-left={-0.9}
        shadow-camera-right={0.9}
        shadow-camera-top={1.1}
        shadow-camera-bottom={-1.1}
        shadow-camera-near={0.5}
        shadow-camera-far={7}
        target-position={[0, 1.2, 0]}
      />
      {/* Fill, so the shadow side of the face keeps its grammar. */}
      <directionalLight position={[-2, 1.5, 2.2]} intensity={0.55} color="#d9e6ff" />
      {/* Two rims: each separates the fingers of one hand from what is behind them. */}
      <directionalLight position={[-1.9, 2.0, -1.8]} intensity={1.5} color="#9fc2ff" />
      <directionalLight position={[2.0, 1.8, -1.8]} intensity={1.0} color="#ffd9b8" />
    </>
  );
}
