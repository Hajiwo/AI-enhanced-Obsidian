import sys, os, json, glob, struct
import numpy as np
src, out, CELL = sys.argv[1], sys.argv[2], float(sys.argv[3])

def load(path):
    vs, fs = [], []
    with open(path, 'r', encoding='ascii', errors='replace') as f:
        for line in f:
            if line.startswith('v '):
                p = line.split(); vs.append((float(p[1]), float(p[2]), float(p[3])))
            elif line.startswith('f '):
                p = line.split(); fs.append([int(t.split('/')[0]) - 1 for t in p[1:4]])
    return np.array(vs, dtype=np.float64), np.array(fs, dtype=np.int64)

def cluster(V, F, labels, cell):
    """Vertex clustering on a grid: all vertices in one cell become their mean."""
    q = np.floor(V / cell).astype(np.int64)
    key = (q[:, 0] + 4096) * (1 << 26) + (q[:, 1] + 4096) * (1 << 13) + (q[:, 2] + 4096)
    uniq, inv = np.unique(key, return_inverse=True)
    n = len(uniq)
    P = np.zeros((n, 3)); cnt = np.bincount(inv, minlength=n)
    for k in range(3): P[:, k] = np.bincount(inv, weights=V[:, k], minlength=n) / cnt
    G = inv[F]
    keep = (G[:, 0] != G[:, 1]) & (G[:, 1] != G[:, 2]) & (G[:, 0] != G[:, 2])
    G, labels = G[keep], labels[keep]
    # drop duplicate faces (same three vertices)
    s = np.sort(G, axis=1); k2 = s[:, 0] * (n + 1) ** 2 + s[:, 1] * (n + 1) + s[:, 2]
    _, first = np.unique(k2, return_index=True); first.sort()
    return P, G[first], labels[first]

parts = []   # {name, side, V, F, regions:[(name, faces)]}
for hemi, side in (('lh', -1), ('rh', 1)):
    Vs, Fs, Ls, names, off = [], [], [], [], 0
    for path in sorted(glob.glob(os.path.join(src, 'pial_DK_obj', hemi + '.pial.DK.*.obj'))):
        name = os.path.basename(path).split('.')[3]
        V, F = load(path)
        Vs.append(V); Fs.append(F + off); Ls.append(np.full(len(F), len(names))); names.append(name); off += len(V)
    V, F, L = cluster(np.vstack(Vs), np.vstack(Fs), np.concatenate(Ls), CELL)
    order = np.argsort(L, kind='stable'); F, L = F[order], L[order]
    regions = [(names[i], int((L == i).sum())) for i in range(len(names))]
    parts.append(dict(name='cortex', side=side, V=V, F=F, regions=regions))
    print(hemi, 'verts', len(V), 'faces', len(F), file=sys.stderr)
for path in sorted(glob.glob(os.path.join(src, 'subcortical_obj', '*.obj'))):
    name = os.path.basename(path)[:-4]
    if 'White-Matter' in name or 'Inf-Lat' in name: continue
    V, F = load(path)
    cell = 1.6 if 'Cerebellum-Cortex' in name else 1.3
    V, F, _ = cluster(V, F, np.zeros(len(F), dtype=np.int64), cell)
    side = -1 if name.startswith('Left-') else 1 if name.startswith('Right-') else 0
    parts.append(dict(name=name.replace('Left-', '').replace('Right-', ''), side=side, V=V, F=F, regions=[]))

allV = np.vstack([p['V'] for p in parts]); lo, hi = allV.min(0), allV.max(0)
head = dict(lo=lo.tolist(), hi=hi.tolist(), source='Brain for Blender, Anderson Winkler, brainder.org, CC BY-SA 3.0; simplified', parts=[])
blobs, off = [], 0
for p in parts:
    q = np.round((p['V'] - lo) / (hi - lo) * 65535).astype('<u2')
    idx = p['F'].astype('<u4').ravel()
    vb, ib = q.tobytes(), idx.tobytes()
    vb += b'\0' * (-len(vb) % 4)
    head['parts'].append(dict(name=p['name'], side=p['side'], v=[off, len(p['V'])], i=[off + len(vb), len(idx)], regions=p['regions']))
    blobs += [vb, ib]; off += len(vb) + len(ib)
hj = json.dumps(head, separators=(',', ':')).encode('utf-8'); hj += b' ' * (-len(hj) % 4)
with open(out, 'wb') as f:
    f.write(struct.pack('<I', len(hj))); f.write(hj)
    for b in blobs: f.write(b)
print('bytes', 4 + len(hj) + off, 'bbox', lo.round(1).tolist(), hi.round(1).tolist(), file=sys.stderr)
print(', '.join(f"{p['name']}{'LR'[p['side']>0] if p['side'] else ''}:{len(p['V'])}" for p in parts[2:]), file=sys.stderr)
