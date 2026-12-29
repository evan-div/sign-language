"""Build the signing avatar: a skinned MakeHuman character on the SignFlow skeleton.

    python pipeline/avatar/build_avatar.py --assets <ara3d-data>/assets --out assets/avatar/signer.glb

The input is MakeHuman's CC0 body, skin weights, morph targets, hair and clothes
(npm package `ara3d-data`, data only -- none of its code is run).

The rule this file exists to keep: THE CANONICAL SKELETON DOES NOT MOVE. Every
sign's reach and contact was solved against those joint positions, so the
character is fitted to the skeleton, never the other way round. That happens in
two steps:

1. The body is warped, once, so its shoulders, eyes and chest depth sit where the
   skeleton and the solved locations already assume they are.
2. Arms, hands and fingers are fitted by their inverse bind matrices, which carry
   each bone from the mesh's own rest pose to the canonical joint, stretched to
   the canonical length. The mesh is stored in its natural A-pose, not in the
   canonical goalpost bind, because skinning weights only behave near the pose
   they were painted in and the goalpost has the elbow folded right up.

The skin is a flat list of "deform bones". The renderer sets their matrices from
the canonical joints (see packages/renderer-three/src/deform.ts), and the rest
directions it needs travel in the GLB's scene extras.
"""
import argparse
import io
import json
import os

import numpy as np
from PIL import Image

from glb import FLOAT, U16, U32, Glb
from pack import Targets, load

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
BODY_VERTS = 13380  # after this come MakeHuman's helper cages

SIDES = {'left': 'L', 'right': 'R'}
FINGER_NUMBER = {'thumb': 1, 'index': 2, 'middle': 3, 'ring': 4, 'pinky': 5}
METACARPAL = {'index': 1, 'middle': 2, 'ring': 3, 'pinky': 4}

# FaceChannel -> [(expression unit, weight, side)]. side splits a symmetric unit.
FACE = {
    'browInnerUp': [('eyebrows-left-inner-up', 1.4, 0), ('eyebrows-right-inner-up', 1.4, 0)],
    'browOuterUpLeft': [('eyebrows-left-up', 1.25, 0), ('eyebrows-left-extern-up', 0.8, 0)],
    'browOuterUpRight': [('eyebrows-right-up', 1.25, 0), ('eyebrows-right-extern-up', 0.8, 0)],
    'browDownLeft': [('eyebrows-left-down', 1.15, 0)],
    'browDownRight': [('eyebrows-right-down', 1.15, 0)],
    'eyeWideLeft': [('eye-left-opened-up', 1.0, 0)],
    'eyeWideRight': [('eye-right-opened-up', 1.0, 0)],
    'eyeSquintLeft': [('eye-left-slit', 1.0, 0)],
    'eyeSquintRight': [('eye-right-slit', 1.0, 0)],
    'eyeBlinkLeft': [('eye-left-closure', 1.0, 0)],
    'eyeBlinkRight': [('eye-right-closure', 1.0, 0)],
    'jawOpen': [('mouth-open', 0.7, 0)],
    'mouthPucker': [('mouth-pursing', 1.0, 0), ('mouth-protusion', 0.5, 0)],
    'mouthFunnel': [('mouth-eversion', 0.8, 0), ('mouth-protusion', 0.6, 0), ('mouth-part-later', 0.5, 0)],
    'mouthPressLeft': [('mouth-compression', 1.0, 1)],
    'mouthPressRight': [('mouth-compression', 1.0, -1)],
    'mouthSmileLeft': [('mouth-corner-puller', 1.0, 1)],
    'mouthSmileRight': [('mouth-corner-puller', 1.0, -1)],
    'mouthFrownLeft': [('mouth-depression', 1.0, 1)],
    'mouthFrownRight': [('mouth-depression', 1.0, -1)],
    'cheekPuff': [],
    'tongueOut': [],
}


def unit(v):
    return v / np.linalg.norm(v)


def frame(y, x_hint):
    """Orthonormal columns [x, y, z] with y exact and x as near the hint as it can be."""
    y = unit(y)
    x = unit(x_hint - y * np.dot(x_hint, y))
    return np.stack([x, y, np.cross(x, y)], 1)


def smoothstep(a, b, v):
    t = np.clip((v - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def monotone(xs, ys, v):
    """Smooth increasing curve through the knots, straight beyond them."""
    xs, ys = np.array(xs, float), np.array(ys, float)
    step, slope = np.diff(xs), np.diff(ys) / np.diff(xs)
    m = np.concatenate([[slope[0]], 2 / (1 / slope[1:] + 1 / slope[:-1]), [slope[-1]]])
    i = np.clip(np.searchsorted(xs, v) - 1, 0, len(step) - 1)
    t = np.clip((v - xs[i]) / step[i], 0, 1)
    h = step[i]
    inside = ((2 * t**3 - 3 * t**2 + 1) * ys[i] + (t**3 - 2 * t**2 + t) * h * m[i]
              + (3 * t**2 - 2 * t**3) * ys[i + 1] + (t**3 - t**2) * h * m[i + 1])
    return inside + np.minimum(v - xs[0], 0) * m[0] + np.maximum(v - xs[-1], 0) * m[-1]


def bone_matrix(rotation, stretch_frame, scale, origin):
    """v -> rotation . (stretch along the bone) . (v - origin), as a 4x4."""
    linear = rotation @ stretch_frame @ np.diag(scale) @ stretch_frame.T
    out = np.eye(4)
    out[:3, :3] = linear
    out[:3, 3] = -linear @ origin
    return out


def canonical_joints():
    with open(os.path.join(ROOT, 'data/skeleton/canonical-skeleton.json')) as fh:
        doc = json.load(fh)
    joints = doc['joints']
    world = {}
    for joint in joints:
        parent = joint['parent']
        if isinstance(parent, int):
            parent = joints[parent]['name'] if parent >= 0 else None
        offset = np.array(joint['offset'], float)
        world[joint['name']] = offset + (world[parent] if parent else 0)
    tips = {t['name']: world[t['joint']] + np.array(t['offset'], float) for t in doc['tipSites']}
    return world, tips


def drawn_shoulder(canon, side, config):
    """Where the mesh's shoulder is drawn: a little below and inside the joint.

    The skeleton's shoulder joint is level with the base of the neck. It is where
    reach is solved, so it stays; drawing the shoulder there makes the figure
    look permanently hunched. The renderer re-aims and re-stretches the upper arm
    every frame so its lower end still meets the elbow exactly.
    """
    dx, dy = config['shoulderDraw']
    return canon[f'{side}_shoulder'] + np.array([-dx if side == 'left' else dx, -dy, 0])


class Character:
    def __init__(self, assets, config):
        self.assets = assets
        self.config = config
        self.meta, self.base = load(f'{assets}/base.pack')
        self.targets = Targets(f'{assets}/targets.pack')
        self.count = self.meta['vertexCount']
        self.raw = self.shape()
        self.fit_body()

    # --- shape ---------------------------------------------------------------

    def shape(self):
        c = self.config
        pos = self.base['positions'].reshape(-1, 3).astype(float).copy()
        male = c['male']
        for gender, g in (('male', male), ('female', 1 - male)):
            if g == 0:
                continue
            for race, r in c['race'].items():
                pos += g * r * self.targets.dense(f'macrodetails/{race}-{gender}-young', self.count)
            for muscle, m in c['muscle'].items():
                for weight, w in c['weight'].items():
                    pos += g * m * w * self.targets.dense(
                        f'macrodetails/universal-{gender}-young-{muscle}muscle-{weight}weight', self.count)
        for name, amount in c.get('details', {}).items():
            pos += amount * self.targets.dense(name, self.count)
        for name, amount in c.get('expression', {}).items():
            for race, r in c['race'].items():
                pos += amount * r * self.targets.dense(f'expression/units/{race}/{name}', self.count)
        return pos

    def joint(self, name, where='head', pos=None):
        pos = self.pos if pos is None else pos
        return pos[self.meta['joints'][f'{name}____{where}']].mean(0)

    def fit_body(self):
        """Warp the body so the skeleton's landmarks and the mesh's agree."""
        canon, _ = canonical_joints()
        raw = self.raw
        shoulder = self.joint('upperarm01.L', pos=raw)
        eye = self.joint('eye.L', pos=raw)
        hip = self.joint('upperleg01.L', pos=raw)
        chin = self.joint('jaw', 'tail', pos=raw)[1]
        eye_y, shoulder_y, hip_y = canon['left_eye'][1], drawn_shoulder(canon, 'left', self.config)[1], canon['left_hip'][1]

        # Height. The head keeps its natural proportions around the eyes; the
        # neck and torso take up whatever difference is left. The skeleton puts
        # the eyes closer to the shoulders than a person has them, and scaling
        # the whole head down to match made it 13% too small.
        s = self.config['headScale'] / 10
        self.scale = s
        torso = (shoulder_y - hip_y) / (shoulder[1] - hip[1])
        y = raw[:, 1]
        out = np.empty_like(raw)
        out[:, 1] = monotone(
            [hip[1] - 1, hip[1], shoulder[1] - 0.6, shoulder[1], chin, eye[1], eye[1] + 1],
            [hip_y - torso, hip_y, shoulder_y - 0.6 * torso, shoulder_y, eye_y - (eye[1] - chin) * s, eye_y, eye_y + s],
            y)

        # Width. The head at its own scale, the body widened to the shoulders.
        wide = drawn_shoulder(canon, 'left', self.config)[0] / shoulder[0]
        rise = smoothstep(shoulder[1], chin, y)
        out[:, 0] = raw[:, 0] * (wide + (s - wide) * rise)

        # Depth: the head sits further back than MakeHuman's forward-necked
        # posture, because the eyes, nose and chin the signs touch do.
        torso_z = shoulder[2] * s
        z = raw[:, 2] * s - torso_z
        eye_z = eye[2] * s - torso_z
        out[:, 2] = z + (canon['left_eye'][2] - 0.004 - eye_z) * smoothstep(shoulder[1] - 0.2, chin, y)

        # The chest is no deeper than the body the reach solver assumes.
        chest = (np.abs(out[:, 0]) < 0.12) & (out[:, 1] > 1.15) & (out[:, 1] < 1.36)
        chest[BODY_VERTS:] = False
        front = out[chest, 2].max()
        limit = self.config['chestDepth']
        self.chest_front = front
        if front > limit:
            ease = 1 - smoothstep(1.34, 1.44, out[:, 1])
            near = 1 - smoothstep(0.16, 0.24, np.abs(out[:, 0]))
            k = 1 + (limit / front - 1) * ease * near
            out[:, 2] = np.where(out[:, 2] > 0, out[:, 2] * k, out[:, 2])
        self.pos = out
        self.canon = canon

    # --- morphs ----------------------------------------------------------------

    def to_fitted(self, delta):
        """A decimetre delta near the head, in fitted metres. The warp is linear there."""
        return delta * self.scale

    def face_deltas(self):
        out = {}
        x = self.pos[:, 0]
        for channel, parts in FACE.items():
            total = np.zeros_like(self.pos)
            for name, weight, side in parts:
                d = sum(r * self.targets.dense(f'expression/units/{race}/{name}', self.count)
                        for race, r in self.config['race'].items() if r)
                if side:
                    d = d * smoothstep(-0.012, 0.012, x * side)[:, None]
                total += weight * d
            if channel == 'cheekPuff':
                for s in 'lr':
                    total += 0.7 * self.targets.dense(f'cheek/{s}-cheek-volume-incr', self.count)
            out[channel] = self.to_fitted(total)
        return out

    # --- fitted parts ------------------------------------------------------------

    def proxy(self, name):
        meta, a = load(f'{self.assets}/proxies/{name}.pack')
        refs = a['refs'].reshape(-1, 3)
        weights = a['weights'].reshape(-1, 3).astype(float)
        scale = np.array([
            abs(self.pos[i][axis] - self.pos[j][axis]) / span
            for axis, (i, j, span) in enumerate(meta['scale'])
        ])
        # meta.scale is ordered x, y, z.
        offsets = a['offsets'].reshape(-1, 3) * scale
        pos = np.einsum('vk,vkc->vc', weights, self.pos[refs]) + offsets
        sizes = a['faceSizes'].astype(int)
        tris, uvs = triangulate(sizes, a['faceVerts'], a['faceUVs'])
        return Part(pos, tris, uvs, a['uvs'].reshape(-1, 2), refs=refs, ref_weights=weights,
                    hides=a['deleteVerts'], meta=meta)

    def body(self):
        sizes = np.full(self.meta['faceCount'], 4)
        tris, uvs = triangulate(sizes, self.base['faceVerts'], self.base['faceUVs'])
        keep = (tris < BODY_VERTS).all(1)
        ids = np.arange(self.count)
        return Part(self.pos, tris[keep], uvs[keep], self.base['uvs'].reshape(-1, 2),
                    refs=np.stack([ids] * 3, 1), ref_weights=np.tile([1.0, 0, 0], (self.count, 1)))


class Part:
    def __init__(self, pos, tris, uv_tris, uvs, refs, ref_weights, hides=(), meta=None):
        self.pos, self.tris, self.uv_tris, self.uvs = pos, tris, uv_tris, uvs
        self.refs, self.ref_weights, self.hides, self.meta = refs, ref_weights, hides, meta

    def carry(self, values):
        """Take per-base-vertex values onto this part's vertices."""
        return np.einsum('vk,vkc->vc', self.ref_weights, values[self.refs])


def triangulate(sizes, verts, uvs):
    starts = np.concatenate([[0], np.cumsum(sizes)[:-1]])
    vt, ut = [], []
    for corner in range(1, int(sizes.max()) - 1):
        rows = starts[sizes > corner + 1]
        pick = np.stack([rows, rows + corner, rows + corner + 1], 1)
        vt.append(verts[pick])
        ut.append(uvs[pick])
    vt, ut = np.concatenate(vt).astype(int), np.concatenate(ut).astype(int)
    solid = (vt[:, 0] != vt[:, 1]) & (vt[:, 1] != vt[:, 2]) & (vt[:, 0] != vt[:, 2])
    return vt[solid], ut[solid]


def vertex_normals(pos, tris):
    a, b, c = pos[tris[:, 0]], pos[tris[:, 1]], pos[tris[:, 2]]
    face = np.cross(b - a, c - a)
    out = np.zeros_like(pos)
    for k in range(3):
        np.add.at(out, tris[:, k], face)
    length = np.linalg.norm(out, axis=1, keepdims=True)
    return out / np.maximum(length, 1e-12)


# --- bones ---------------------------------------------------------------------


def build_bones(ch):
    """Deform bones: name -> inverse bind, plus the rest directions the runtime needs."""
    canon, tips = canonical_joints()
    bones, rest = {}, {}
    for name in ('pelvis', 'spine1', 'spine2', 'spine3', 'neck', 'head', 'left_collar', 'right_collar'):
        m = np.eye(4)
        m[:3, 3] = -canon[name]
        bones[name] = m

    lat = ch.config['armGirth']
    # MakeHuman's finger joints run nearer the back of the hand than its middle.
    # Set back, finger flesh is centred on the bone and the palm's skin lands
    # where the engine's 'palm' contact site already is, 15mm out.
    inset = np.eye(4)
    inset[2, 3] = -ch.config['handInset']

    for side, s in SIDES.items():
        S, E, W = (ch.joint(f'{n}.{s}') for n in ('upperarm01', 'lowerarm01', 'wrist'))
        up, fore = E - S, W - E
        hinge = unit(np.cross(up, fore))
        ce, cw = canon[f'{side}_elbow'], canon[f'{side}_wrist']
        cs = drawn_shoulder(canon, side, ch.config)
        stretch_up = np.linalg.norm(ce - cs) / np.linalg.norm(up)
        stretch_fore = np.linalg.norm(cw - ce) / np.linalg.norm(fore)
        rest[side] = {'upper': unit(up).tolist(), 'fore': unit(fore).tolist(), 'hinge': hinge.tolist(),
                      'shoulder': (cs - canon[f'{side}_shoulder']).tolist(),
                      'upperLength': float(np.linalg.norm(ce - cs)),
                      'stretch': [round(float(stretch_up), 3), round(float(stretch_fore), 3)]}
        fu, ff = frame(up, hinge), frame(fore, hinge)
        eye3 = np.eye(3)
        soft = 1 + (stretch_up - 1) * 0.3
        bones[f'{side}_deltoid'] = bone_matrix(eye3, fu, [1, soft, 1], S)
        bones[f'{side}_upper_a'] = bone_matrix(eye3, fu, [lat, stretch_up, lat], S)
        bones[f'{side}_upper_b'] = bone_matrix(eye3, fu, [lat, stretch_up, lat], S)
        bones[f'{side}_fore_a'] = bone_matrix(eye3, ff, [lat, stretch_fore, lat], E)
        bones[f'{side}_fore_b'] = bone_matrix(eye3, ff, [lat, stretch_fore, lat], E)

        # The hand. Canonical identity is fingers +Y, palm +Z, thumb toward the midline.
        t = 1.0 if side == 'right' else -1.0
        knuckle = {f: ch.joint(f'finger{FINGER_NUMBER[f]}-1.{s}') for f in METACARPAL}
        across = knuckle['index'] - knuckle['pinky']      # toward the thumb
        along = (knuckle['middle'] + knuckle['ring']) / 2 - W
        rest_hand = frame(along, across * t)              # columns: canonical x, y, z
        # A right-handed frame with x toward the thumb on the right hand has the
        # palm at +z; on the left x is flipped with it, so the same holds.
        to_canon = rest_hand.T
        rest[side]['hand'] = to_canon.tolist()
        rest[side]['palmStretch'] = {}
        girth = ch.config['handGirth']
        bones[f'{side}_wrist'] = bone_matrix(to_canon, np.eye(3), [girth] * 3, W)
        for finger in METACARPAL:
            target = canon[f'{side}_{finger}1'] - cw
            source = to_canon @ (knuckle[finger] - W)
            # The affine map fixing the wrist and carrying this knuckle onto its
            # joint: rotate the ray, stretch along it.
            turn = frame(target, np.array([1.0, 0, 0])) @ frame(source, np.array([1.0, 0, 0])).T
            fr = frame(knuckle[finger] - W, rest_hand[:, 0])
            k = np.linalg.norm(target) / np.linalg.norm(source)
            rest[side]['palmStretch'][finger] = round(float(k), 3)
            bones[f'{side}_{finger}0'] = bone_matrix(turn @ to_canon, fr, [girth, k, girth], W)

        for finger, number in FINGER_NUMBER.items():
            heads = [ch.joint(f'finger{number}-{i}.{s}') for i in (1, 2, 3)]
            heads.append(ch.joint(f'finger{number}-3.{s}', 'tail'))
            names = [f'{side}_{finger}{i}' for i in (1, 2, 3)]
            ends = [canon[n] for n in names] + [tips[f'{side}_{finger}_tip']]
            if finger == 'thumb':
                # The direction the thumb curls in: which way its pad faces.
                d1, d3 = unit(heads[1] - heads[0]), unit(heads[3] - heads[2])
                pad = unit(d3 - d1 * np.dot(d1, d3))
                roll = np.deg2rad(ch.config['thumbRoll']) * t
                d2 = unit(heads[2] - heads[1])
                pad = pad * np.cos(roll) + np.cross(d2, pad) * np.sin(roll)
                rest[side]['thumb'] = {'dirs': [], 'pad': pad.tolist()}
            for i, name in enumerate(names):
                source, target = heads[i + 1] - heads[i], ends[i + 1] - ends[i]
                k = np.linalg.norm(target) / np.linalg.norm(source)
                rest[side].setdefault('fingerStretch', {}).setdefault(finger, []).append(round(float(k), 3))
                fg = ch.config['fingerGirth']
                if finger == 'thumb':
                    # Stored in canonical directions; the runtime rolls the pad.
                    fr = frame(source, np.cross(unit(source), pad))
                    bones[name] = bone_matrix(fr.T, fr, [fg, k, fg], heads[i])
                else:
                    fr = frame(source, rest_hand[:, 0])
                    bones[name] = bone_matrix(frame(target, np.array([1.0, 0, 0])) @ fr.T, fr,
                                              [fg, k, fg], heads[i])
        for name in list(bones):
            if name.startswith(side) and 'thumb' not in name and (name[-1].isdigit() or name.endswith('wrist')):
                bones[name] = inset @ bones[name]
    return bones, rest


def weight_map(ch, names):
    """MakeHuman bone -> [(deform bone, share)]."""
    out = {}
    torso = {
        'root': [('pelvis', 1)], 'spine05': [('pelvis', 1)], 'spine04': [('pelvis', .3), ('spine1', .7)],
        'spine03': [('spine1', .5), ('spine2', .5)], 'spine02': [('spine2', .6), ('spine3', .4)],
        'spine01': [('spine3', 1)], 'neck01': [('spine3', .5), ('neck', .5)],
        'neck02': [('neck', 1)], 'neck03': [('neck', .45), ('head', .55)],
    }
    for bone in ch.meta['bones']:
        name = bone['name']
        stem, _, s = name.partition('.')
        side = {'L': 'left', 'R': 'right'}.get(s)
        if name in torso:
            out[name] = torso[name]
        elif stem.startswith(('pelvis', 'upperleg', 'lowerleg', 'foot', 'toe')):
            out[name] = [('pelvis', 1)]
        elif stem == 'breast':
            out[name] = [('spine3', 1)]
        elif stem == 'clavicle':
            out[name] = [(f'{side}_collar', 1)]
        elif stem == 'shoulder01':
            out[name] = [(f'{side}_deltoid', 1)]
        elif stem in ('upperarm01', 'upperarm02', 'lowerarm01', 'lowerarm02'):
            out[name] = [(f"{side}_{'upper' if stem[0] == 'u' else 'fore'}_{'a' if stem[-1] == '1' else 'b'}", 1)]
        elif stem == 'wrist':
            out[name] = [(f'{side}_wrist', 1)]
        elif stem.startswith('metacarpal'):
            finger = {v: k for k, v in METACARPAL.items()}[int(stem[-1])]
            out[name] = [(f'{side}_{finger}0', 1)]
        elif stem.startswith('finger'):
            number, _, segment = stem[6:].partition('-')
            finger = {v: k for k, v in FINGER_NUMBER.items()}[int(number)]
            out[name] = [(f'{side}_{finger}{segment}', 1)]
        else:
            out[name] = [('head', 1)]
    order = {n: i for i, n in enumerate(names)}
    table = np.zeros((len(ch.meta['bones']), len(names)))
    for i, bone in enumerate(ch.meta['bones']):
        for target, share in out[bone['name']]:
            table[i, order[target]] = share
    return table


def base_weights(ch, names):
    table = weight_map(ch, names)
    off = ch.base['wOff'].astype(int)
    dense = np.zeros((ch.count, len(names)))
    rows = np.repeat(np.arange(ch.count), np.diff(off))
    np.add.at(dense, rows, table[ch.base['wBone']] * ch.base['wVal'][:, None])
    total = dense.sum(1, keepdims=True)
    dense = np.where(total > 1e-6, dense / np.maximum(total, 1e-6), 0)
    dense[total[:, 0] <= 1e-6, names.index('pelvis')] = 1
    return dense


def relax(pos, dense, radius):
    """Average weights over near neighbours.

    A shirt's armhole takes its weights from both arm and chest, vertex by
    vertex. Raise the arm and the cloth between them folds inside out.
    """
    out = np.empty_like(dense)
    for start in range(0, len(pos), 1024):
        block = pos[start:start + 1024]
        d2 = ((block[:, None] - pos[None]) ** 2).sum(2)
        near = np.where(d2 < radius ** 2, np.exp(-3 * d2 / radius ** 2), 0)
        out[start:start + 1024] = near @ dense / near.sum(1, keepdims=True)
    return out


def top4(dense):
    order = np.argsort(-dense, axis=1)[:, :4]
    w = np.take_along_axis(dense, order, 1)
    w = w / np.maximum(w.sum(1, keepdims=True), 1e-9)
    order = np.where(w > 0, order, 0)
    return order, w


# --- output --------------------------------------------------------------------


def encode(image, size, quality=None):
    if image.mode not in ('RGB', 'RGBA'):
        image = image.convert('RGBA')
    image = image.resize((size, size), Image.LANCZOS) if image.width != size else image
    buf = io.BytesIO()
    if quality:
        image.convert('RGB').save(buf, 'JPEG', quality=quality, optimize=True)
        return buf.getvalue(), 'image/jpeg'
    image.save(buf, 'PNG', optimize=True)
    return buf.getvalue(), 'image/png'


def emit(glb, name, part, tris, uv_tris, dense, material, normals, morphs=None):
    """Write one skinned mesh, splitting vertices only where the UVs split."""
    pairs = np.stack([tris.ravel(), uv_tris.ravel()], 1)
    unique, inverse = np.unique(pairs, axis=0, return_inverse=True)
    vid, uid = unique[:, 0], unique[:, 1]
    uv = part.uvs[uid].copy()
    uv[:, 1] = 1 - uv[:, 1]
    joints, weights = top4(dense[vid])
    attributes = {
        'POSITION': glb.accessor(part.pos[vid], 'VEC3', FLOAT, 34962, bounds=True),
        'NORMAL': glb.accessor(normals[vid], 'VEC3', FLOAT, 34962),
        'TEXCOORD_0': glb.accessor(uv, 'VEC2', FLOAT, 34962),
        'JOINTS_0': glb.accessor(joints, 'VEC4', U16, 34962),
        'WEIGHTS_0': glb.accessor(weights, 'VEC4', FLOAT, 34962),
    }
    primitive = {'attributes': attributes, 'material': material,
                 'indices': glb.accessor(inverse.reshape(-1), 'SCALAR', U32, 34963)}
    mesh = {'name': name, 'primitives': [primitive]}
    if morphs:
        primitive['targets'] = [
            {'POSITION': glb.sparse_vec3(d[vid], 2e-5), 'NORMAL': glb.sparse_vec3(n[vid], 4e-3)}
            for d, n in morphs.values()
        ]
        mesh['weights'] = [0] * len(morphs)
        mesh['extras'] = {'targetNames': list(morphs)}
    index = glb.add('meshes', mesh)
    node = glb.add('nodes', {'name': name, 'mesh': index, 'skin': 0})
    glb.doc['scenes'][0]['nodes'].append(node)
    return len(vid), len(tris)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--assets', required=True)
    parser.add_argument('--config', default=os.path.join(HERE, 'signer.json'))
    parser.add_argument('--out', default=os.path.join(ROOT, 'apps/web/public/avatar/signer.glb'))
    args = parser.parse_args()
    with open(args.config) as fh:
        config = json.load(fh)

    ch = Character(args.assets, config)
    bones, rest = build_bones(ch)
    names = list(bones)
    weights = base_weights(ch, names)
    deltas = ch.face_deltas()

    glb = Glb()
    for name in names:
        glb.doc['scenes'][0]['nodes'].append(glb.add('nodes', {'name': name}))
    inverse = np.stack([bones[n].T.reshape(-1) for n in names])
    glb.add('skins', {'joints': list(range(len(names))),
                      'inverseBindMatrices': glb.accessor(inverse, 'MAT4', FLOAT)})
    glb.doc['scenes'][0]['extras'] = {'rest': rest}

    textures = f'{args.assets}/textures'

    def material(name, file=None, size=1024, quality=88, color=(1, 1, 1), rough=0.6, alpha=None,
                 normal=None, double=False, edit=None):
        entry = {'name': name, 'pbrMetallicRoughness': {
            'baseColorFactor': [*color, 1], 'metallicFactor': 0, 'roughnessFactor': rough}}
        if file:
            image = Image.open(f'{textures}/{file}')
            if edit:
                image = edit(image)
            data, mime = encode(image, size, None if alpha else quality)
            entry['pbrMetallicRoughness']['baseColorTexture'] = {'index': glb.texture(data, mime)}
        if normal:
            data, mime = encode(Image.open(f'{textures}/{normal}'), 1024, 88)
            entry['normalTexture'] = {'index': glb.texture(data, mime)}
        if alpha:
            entry['alphaMode'] = alpha
            if alpha == 'MASK':
                entry['alphaCutoff'] = 0.4
        if double:
            entry['doubleSided'] = True
        return glb.add('materials', entry)

    def morphs_for(part, scale=1.0):
        rest_normals = vertex_normals(part.pos, part.tris)
        out = {}
        for channel, delta in deltas.items():
            d = part.carry(delta) * scale
            if channel == 'tongueOut' and part.meta and part.meta.get('kind') == 'tongue':
                front = part.pos[:, 2]
                ahead = smoothstep(front.min(), front.max(), front)
                d = np.stack([0 * ahead, -0.010 * ahead ** 2, 0.030 * ahead], 1)
            out[channel] = (d, vertex_normals(part.pos + d, part.tris) - rest_normals)
        return out

    report = []
    body = ch.body()
    normals = vertex_normals(body.pos, body.tris)
    clothes = [ch.proxy(n) for n in config['clothes']]
    hidden = np.zeros(ch.count, bool)
    for part in clothes:
        hidden[part.hides] = True
    # deleteVerts reaches the wrist. Skin that moves with the hand at all stays, or
    # a bent wrist opens a gap between hand and cuff.
    hand_bones = [i for i, n in enumerate(names) if n.split('_')[-1] == 'wrist' or n[-1].isdigit()
                  and not n.startswith('spine')]
    hidden &= weights[:, hand_bones].sum(1) < 0.02
    show = ~hidden[body.tris].all(1)
    head = weights[:, names.index('head')][body.tris].max(1) > 0.05
    skin = material('skin', config['skin'], 2048, 90, rough=0.52,
                    color=config['skinColor'])
    for label, pick, morphs in (('skin_head', show & head, morphs_for(body)), ('skin_body', show & ~head, None)):
        report.append((label, *emit(glb, label, body, body.tris[pick], body.uv_tris[pick], weights, skin,
                                    normals, morphs)))

    def fitted(label, part, mat, morph=False):
        dense = part.carry(weights)
        dense = np.maximum(dense, 0)
        if label.startswith('cloth'):
            dense = relax(part.pos, dense, 0.032)
        report.append((label, *emit(glb, label, part, part.tris, part.uv_tris, dense, mat,
                                    vertex_normals(part.pos, part.tris), morphs_for(part) if morph else None)))

    for i, part in enumerate(clothes):
        m = part.meta['material']
        fitted(f'cloth_{i}', part, material(f'cloth_{i}', m['diffuse'], 1024, 86, rough=0.88,
                                           normal=m.get('normal'), double=True))
    eyes = ch.proxy('eyes_high-poly')
    # The eye mesh wears a clear cornea shell, mapped to a see-through patch of
    # its texture. Drawn opaque it hides the iris, so it is dropped; the wet look
    # comes from the material instead.
    clear = np.asarray(Image.open(f"{textures}/{config['eyes']}").convert('RGBA'))[..., 3]
    centre = eyes.uvs[eyes.uv_tris].mean(1)
    px = np.clip((centre * [clear.shape[1], clear.shape[0]]).astype(int), 0, clear.shape[0] - 1)
    opaque = clear[clear.shape[0] - 1 - px[:, 1], px[:, 0]] > 200
    eyes.tris, eyes.uv_tris = eyes.tris[opaque], eyes.uv_tris[opaque]
    fitted('eyes', eyes, material('eyes', config['eyes'], 512, 92, rough=0.12), True)
    fitted('brows', ch.proxy(config['brows']), material(
        'brows', f"eyebrows_{config['brows'].split('_')[1]}.png", 512, alpha='BLEND', rough=0.8,
        color=config['browColor'], double=True), True)
    fitted('lashes', ch.proxy('eyelashes_eyelashes01'), material(
        'lashes', 'eyelashes_eyelashes01.png', 512, alpha='BLEND', rough=0.8, double=True), True)
    fitted('teeth', ch.proxy('teeth_teeth_base'), material(
        'teeth', 'teeth_teeth_base.png', 512, 88, rough=0.35, color=(0.95, 0.84, 0.76)), True)
    fitted('tongue', ch.proxy('tongue_tongue01'), material(
        'tongue', 'tongue_tongue01.jpg', 256, 88, rough=0.4), True)
    hair = ch.proxy(config['hair'])
    fitted('hair', hair, material('hair', hair.meta['material']['diffuse'], 1024, alpha='MASK', rough=0.55,
                                  color=config['hairColor'], double=True))

    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    size = glb.write(args.out)
    for row in report:
        print('%-10s %6d verts %6d tris' % row)
    print('scale %.4f  chest front %.3f' % (ch.scale, ch.chest_front))
    for side, s in SIDES.items():
        sh = ch.joint(f'upperarm01.{s}')
        print(side, 'shoulder', np.round(sh, 3), 'vs', ch.canon[f'{side}_shoulder'], 'stretch', rest[side]['stretch'],
              rest[side]['palmStretch'], rest[side]['fingerStretch'])
    vis = ch.pos[:BODY_VERTS]
    mid = np.abs(vis[:, 0]) < 0.01
    print('nose tip', np.round(vis[mid][vis[mid][:, 2].argmax()], 3), 'eye', np.round(ch.joint('eye.L'), 3),
          'crown', round(vis[:, 1].max(), 3), 'floor', round(vis[:, 1].min(), 3))
    print(f'{args.out}: {size / 1e6:.2f} MB')


if __name__ == '__main__':
    main()
