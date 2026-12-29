"""A small GLB writer: just the parts of glTF 2.0 the avatar needs."""
import json
import struct

import numpy as np

FLOAT, U16, U32, U8 = 5126, 5123, 5125, 5121


class Glb:
    def __init__(self):
        self.bin = bytearray()
        self.doc = {
            'asset': {'version': '2.0', 'generator': 'signflow build_avatar'},
            'scene': 0, 'scenes': [{'nodes': []}], 'nodes': [], 'meshes': [], 'materials': [],
            'textures': [], 'images': [], 'samplers': [{'magFilter': 9729, 'minFilter': 9987}],
            'accessors': [], 'bufferViews': [], 'skins': [],
        }

    def view(self, data, target=None):
        while len(self.bin) % 4:
            self.bin.append(0)
        entry = {'buffer': 0, 'byteOffset': len(self.bin), 'byteLength': len(data)}
        if target:
            entry['target'] = target
        self.bin += data
        self.doc['bufferViews'].append(entry)
        return len(self.doc['bufferViews']) - 1

    def accessor(self, array, kind, component, target=None, bounds=False):
        dtype = {FLOAT: '<f4', U16: '<u2', U32: '<u4', U8: 'u1'}[component]
        array = np.ascontiguousarray(array, dtype)
        entry = {'bufferView': self.view(array.tobytes(), target), 'componentType': component,
                 'count': len(array), 'type': kind}
        if bounds:
            entry['min'] = array.min(0).tolist()
            entry['max'] = array.max(0).tolist()
        self.doc['accessors'].append(entry)
        return len(self.doc['accessors']) - 1

    def sparse_vec3(self, array, eps):
        """A morph delta, storing only the vertices that move."""
        array = np.asarray(array, '<f4')
        moved = np.where(np.abs(array).max(1) > eps)[0]
        entry = {'componentType': FLOAT, 'count': len(array), 'type': 'VEC3',
                 'min': [0, 0, 0], 'max': [0, 0, 0]}
        if len(moved):
            values = np.ascontiguousarray(array[moved])
            entry['min'] = np.minimum(values.min(0), 0).tolist()
            entry['max'] = np.maximum(values.max(0), 0).tolist()
            entry['sparse'] = {
                'count': len(moved),
                'indices': {'bufferView': self.view(moved.astype('<u4').tobytes()), 'componentType': U32},
                'values': {'bufferView': self.view(values.tobytes())},
            }
        self.doc['accessors'].append(entry)
        return len(self.doc['accessors']) - 1

    def texture(self, data, mime):
        self.doc['images'].append({'bufferView': self.view(data), 'mimeType': mime})
        self.doc['textures'].append({'source': len(self.doc['images']) - 1, 'sampler': 0})
        return len(self.doc['textures']) - 1

    def add(self, kind, entry):
        self.doc[kind].append(entry)
        return len(self.doc[kind]) - 1

    def write(self, path):
        while len(self.bin) % 4:
            self.bin.append(0)
        self.doc['buffers'] = [{'byteLength': len(self.bin)}]
        doc = {k: v for k, v in self.doc.items() if v != []}
        head = json.dumps(doc, separators=(',', ':')).encode()
        head += b' ' * (-len(head) % 4)
        total = 12 + 8 + len(head) + 8 + len(self.bin)
        with open(path, 'wb') as fh:
            fh.write(struct.pack('<4sII', b'glTF', 2, total))
            fh.write(struct.pack('<I4s', len(head), b'JSON') + head)
            fh.write(struct.pack('<I4s', len(self.bin), b'BIN\0') + bytes(self.bin))
        return total
