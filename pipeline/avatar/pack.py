"""Reader for the MHP1 container the MakeHuman CC0 data ships in.

gzip( b"MHP1" | u32 header length | JSON header | raw little-endian arrays )
"""
import gzip
import json
import struct

import numpy as np

DTYPES = {
    'Uint32Array': '<u4', 'Int32Array': '<i4', 'Float32Array': '<f4',
    'Uint16Array': '<u2', 'Int16Array': '<i2', 'Uint8Array': 'u1', 'Int8Array': 'i1',
}


def load(path):
    with open(path, 'rb') as fh:
        raw = gzip.decompress(fh.read())
    if raw[:4] != b'MHP1':
        raise ValueError(f'{path}: not an MHP1 pack')
    size = struct.unpack_from('<I', raw, 4)[0]
    header = json.loads(raw[8:8 + size])
    base = 8 + size
    arrays = {
        a['name']: np.frombuffer(raw, DTYPES[a['type']], a['length'], base + a['offset'])
        for a in header['arrays']
    }
    return header['meta'], arrays


class Targets:
    """Sparse morph targets, in decimetres."""

    def __init__(self, path):
        meta, self.a = load(path)
        self.table = meta['targets']

    def dense(self, name, count):
        start, size, scale = self.table[name]
        part = slice(start, start + size)
        idx = np.cumsum(self.a['idx'][part].astype(np.int64)) & 0xFFFF
        out = np.zeros((count, 3))
        for axis, key in enumerate('xyz'):
            lo = self.a[key + 'lo'][part].astype(np.uint16)
            hi = self.a[key + 'hi'][part].astype(np.uint16)
            # Values are delta-coded along the target, like the indices.
            steps = (lo | (hi << 8)).astype(np.uint16).astype(np.int64)
            out[idx, axis] = (np.cumsum(steps) & 0xFFFF).astype(np.uint16).view(np.int16) * scale
        return out
