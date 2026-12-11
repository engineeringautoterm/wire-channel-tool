import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { mergeVertices, mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { zipSync, strToU8 } from 'fflate';
import Module from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';

THREE.Mesh.prototype.raycast = acceleratedRaycast;
const V3 = THREE.Vector3;
const $ = id => document.getElementById(id);
const UP = new V3(0, 0, 1);
const COL = { ok: new THREE.Color('#2fb37a'), thin: new THREE.Color('#f0a32a'), bad: new THREE.Color('#e5484d'), end: new THREE.Color('#8a93a6') };

let wasm, Manifold;

// ---------- state ----------
const S = {
  part: null,          // {name, raw, xf, geom, mesh, bvh, man, box}
  channels: [],
  active: -1,
  sel: -1,             // selected point index in active channel
  mode: 'idle',        // idle | entry | exit | flat
  pending: null,
  cut: null,           // {man, tubes, mesh}
  minWall: 1.2,
  density: 1.08,
  results: []          // per channel analysis
};
const undoStack = [], redoStack = [];

// ---------- three setup ----------
const view = $('view');
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.localClippingEnabled = true;
view.prepend(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 10000);
camera.up.set(0, 0, 1);
camera.position.set(120, -160, 120);
const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enableDamping = true;
scene.add(new THREE.HemisphereLight(0xffffff, 0x8890a0, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(1, -1.5, 2); scene.add(sun);
const fill = new THREE.DirectionalLight(0xffffff, 0.6); fill.position.set(-1, 1, -0.5); scene.add(fill);
let grid = null;

const clip = new THREE.Plane(new V3(0, 0, -1), 0);
const partMat = new THREE.MeshStandardMaterial({ color: 0x8e9bb0, roughness: 0.75, metalness: 0, flatShading: true, side: THREE.DoubleSide, transparent: true });
const cutMat = new THREE.MeshStandardMaterial({ color: 0xc9cfd9, roughness: 0.7, metalness: 0, flatShading: true, side: THREE.DoubleSide });
const tubeMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, side: THREE.DoubleSide });
const tubeMatDim = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, side: THREE.DoubleSide, transparent: true, opacity: 0.45 });
const tubeGroup = new THREE.Group(); scene.add(tubeGroup);
const markGroup = new THREE.Group(); scene.add(markGroup);

const tc = new TransformControls(camera, renderer.domElement);
tc.setSize(0.8);
scene.add(tc.getHelper());
tc.addEventListener('dragging-changed', e => {
  orbit.enabled = !e.value;
  if (e.value) pushUndo();
  else if (tc.object) endDrag();
});
tc.addEventListener('objectChange', () => {
  const ch = S.channels[S.active]; if (!ch || S.sel < 0 || !tc.object) return;
  const p = tc.object.position; ch.pts[S.sel] = [p.x, p.y, p.z];
  dirty();
});

function resize() {
  const w = view.clientWidth, h = view.clientHeight;
  renderer.setSize(w, h, false); camera.aspect = w / Math.max(1, h); camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(view);

let needs = false;
const dirty = () => { needs = true; };
renderer.setAnimationLoop(() => {
  if (needs) { needs = false; refreshChannels(); }
  orbit.update(); renderer.render(scene, camera);
});

// ---------- UI helpers ----------
let toastT;
function toast(msg, err) {
  const t = $('toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toastT); toastT = setTimeout(() => t.className = 'toast', err ? 6000 : 3200);
}
function busy(on, txt) { $('busy').hidden = !on; if (txt) $('busyTxt').textContent = txt; }
const later = fn => new Promise(r => setTimeout(() => r(fn()), 30));
const fmt = (n, d = 1) => (Math.round(n * 10 ** d) / 10 ** d).toLocaleString('en', { minimumFractionDigits: d, maximumFractionDigits: d });

function setHint() {
  const h = $('hint');
  const m = { entry: 'Click the surface where the wire goes in. Esc cancels.', exit: 'Now click where the wire comes out.', flat: 'Click the face that should sit on the print bed.' }[S.mode];
  h.className = 'hintbox' + (m ? ' go' : '');
  if (m) h.textContent = m;
  else if (!S.part) h.textContent = 'Drop a STEP, STL or 3MF here, or load the demo part.';
  else if (!S.channels.length) h.textContent = 'Press “New channel”, then click entry and exit on the part.';
  else if ($('showCut').checked && S.cut) h.textContent = 'Showing the cut part. Untick “Show cut” to edit the route.';
  else h.textContent = S.sel >= 0 ? 'Drag the arrows to move the point. Ends snap back to the surface.' : 'Click a point on the route to move it.';
}

// ---------- undo ----------
const snap = () => JSON.stringify({ c: S.channels, a: S.active });
function pushUndo() { undoStack.push(snap()); if (undoStack.length > 100) undoStack.shift(); redoStack.length = 0; }
function restore(s) { const o = JSON.parse(s); S.channels = o.c; S.active = o.a; S.sel = -1; tc.detach(); changed(); }
function undo() { if (!undoStack.length) return; redoStack.push(snap()); restore(undoStack.pop()); }
function redo() { if (!redoStack.length) return; undoStack.push(snap()); restore(redoStack.pop()); }

// ---------- part handling ----------
function ingest(geo) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(new Float32Array(g.getAttribute('position').array), 3));
  return out;
}
function recenterFor(raw, xf) {
  const g = raw.clone().applyMatrix4(xf); g.computeBoundingBox();
  const b = g.boundingBox, c = b.getCenter(new V3());
  return new THREE.Matrix4().makeTranslation(-c.x, -c.y, -b.min.z);
}
function toManifold(g) {
  for (const tol of [1e-5, 1e-4, 1e-3, 1e-2]) {
    const m = mergeVertices(g.clone(), tol);
    const pos = m.getAttribute('position').array, idx = m.index.array;
    const tv = [];
    for (let i = 0; i < idx.length; i += 3) { const a = idx[i], b = idx[i + 1], c = idx[i + 2]; if (a !== b && b !== c && a !== c) tv.push(a, b, c); }
    for (const flip of [false, true]) {
      if (flip) for (let i = 0; i < tv.length; i += 3) { const t = tv[i]; tv[i] = tv[i + 1]; tv[i + 1] = t; }
      try {
        const mesh = new wasm.Mesh({ numProp: 3, vertProperties: new Float32Array(pos), triVerts: new Uint32Array(tv) });
        mesh.merge();
        const man = new Manifold(mesh);
        if (man.isEmpty() || man.volume() <= 0) { man.delete(); continue; }
        return { man, tol };
      } catch (e) { /* try next */ }
    }
  }
  return { man: null };
}
function rebuildPart() {
  const P = S.part;
  const g = P.raw.clone().applyMatrix4(P.xf);
  const geom = mergeVertices(g, 1e-5);
  geom.computeVertexNormals();
  P.bvh = new MeshBVH(geom); geom.boundsTree = P.bvh;
  if (P.mesh) { scene.remove(P.mesh); P.mesh.geometry.dispose(); }
  P.geom = geom;
  P.mesh = new THREE.Mesh(geom, partMat); P.mesh.renderOrder = 2; scene.add(P.mesh);
  geom.computeBoundingBox(); P.box = geom.boundingBox.clone();
  if (P.man) P.man.delete();
  const r = toManifold(g); P.man = r.man;
  if (grid) scene.remove(grid);
  const sz = P.box.getSize(new V3()), gs = Math.ceil(Math.max(sz.x, sz.y) * 1.6 / 10) * 10 + 20;
  grid = new THREE.GridHelper(gs, gs / 10, 0x7f8794, 0xb3b9c4); grid.rotation.x = Math.PI / 2; grid.material.transparent = true; grid.material.opacity = 0.5; scene.add(grid);
  buildBed();
  clearCut(); updatePartUI(); applyView(); changed();
}
// ---------- print orientation ----------
let bed = null, arrow = null;
const hoverDisc = new THREE.Mesh(new THREE.CircleGeometry(1, 40), new THREE.MeshBasicMaterial({ color: 0xff6a1a, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthTest: false }));
hoverDisc.renderOrder = 12; hoverDisc.visible = false; scene.add(hoverDisc);
function buildBed() {
  const P = S.part, b = P.box, s = b.getSize(new V3()), m = Math.max(s.x, s.y) * 0.12 + 4;
  if (bed) { scene.remove(bed); bed.geometry.dispose(); }
  if (arrow) { scene.remove(arrow); arrow.dispose(); }
  bed = new THREE.Mesh(new THREE.PlaneGeometry(s.x + 2 * m, s.y + 2 * m), new THREE.MeshBasicMaterial({ color: 0xff6a1a, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false }));
  bed.position.set((b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, -0.02); scene.add(bed);
  const len = Math.max(12, s.z * 0.6 + 8);
  arrow = new THREE.ArrowHelper(new V3(0, 0, 1), new V3(b.max.x + m * 0.6, b.min.y - m * 0.6, 0), len, 0xd9530c, len * 0.22, len * 0.12);
  scene.add(arrow);
}
function flatCands(raw) {
  const p = raw.getAttribute('position').array, groups = new Map();
  const a = new V3(), b = new V3(), c = new V3(), n = new V3();
  for (let i = 0; i < p.length; i += 9) {
    a.fromArray(p, i); b.fromArray(p, i + 3); c.fromArray(p, i + 6);
    n.subVectors(b, a).cross(c.clone().sub(a)); const ar = n.length() / 2; if (ar < 1e-9) continue; n.normalize();
    const k = `${Math.round(n.x * 60)},${Math.round(n.y * 60)},${Math.round(n.z * 60)},${Math.round(n.dot(a) * 5)}`;
    const g = groups.get(k); if (g) { g.n.addScaledVector(n, ar); g.area += ar; } else groups.set(k, { n: n.clone().multiplyScalar(ar), area: ar, d: n.dot(a) });
  }
  const top = [...groups.values()].sort((x, y) => y.area - x.area).slice(0, 40), out = [];
  for (const g of top) {
    g.n.normalize(); let mx = -Infinity, mn = Infinity;
    for (let i = 0; i < p.length; i += 3) { const d = g.n.x * p[i] + g.n.y * p[i + 1] + g.n.z * p[i + 2]; if (d > mx) mx = d; if (d < mn) mn = d; }
    const tol = Math.max(0.2, (mx - mn) * 0.002);
    let dir = null;
    if (Math.abs(g.d - mx) < tol) dir = g.n.clone(); else if (Math.abs(g.d - mn) < tol) dir = g.n.clone().negate();
    if (dir && !out.some(o => o.n.dot(dir) > 0.999)) out.push({ n: dir, area: g.area });
    if (out.length >= 6) break;
  }
  return out;
}
function autoFlat() {
  const P = S.part; if (!P) return;
  if (!P.cands) P.cands = flatCands(P.raw);
  if (!P.cands.length) { toast('No flat faces found. Use “Pick bed face” instead.'); return; }
  for (let tries = 0; tries < P.cands.length; tries++) {
    P.ci = ((P.ci ?? -1) + 1) % P.cands.length;
    const n = P.cands[P.ci].n.clone().transformDirection(P.xf);
    if (n.z > -0.999 || P.cands.length === 1) {
      P.orientNote = `Flat face ${P.ci + 1} of ${P.cands.length} on the bed (${fmt(P.cands[P.ci].area / 100)} cm²). Press again for the next one.`;
      if (n.z > -0.999) applyDelta(new THREE.Matrix4().makeRotationFromQuaternion(new THREE.Quaternion().setFromUnitVectors(n, new V3(0, 0, -1))));
      else updatePartUI();
      return;
    }
  }
}
function setPart(raw, name) {
  S.part = { name, raw, xf: new THREE.Matrix4() };
  S.part.xf.premultiply(recenterFor(raw, S.part.xf));
  S.channels = []; S.active = -1; S.sel = -1; tc.detach(); undoStack.length = redoStack.length = 0;
  rebuildPart(); fitView();
  if (!S.part.man) toast('This mesh is not watertight, so the cut will not work yet. Repair it first (Fusion: Mesh › Repair, or Meshmixer/Netfabb), then load it again. Routing and checks still work.', true);
}
function applyDelta(M) {
  const P = S.part; if (!P) return;
  const nx = P.xf.clone().premultiply(M);
  const T = recenterFor(P.raw, nx), total = T.clone().multiply(M);
  P.xf.premultiply(total);
  pushUndo();
  for (const ch of S.channels) {
    ch.pts = ch.pts.map(p => new V3(...p).applyMatrix4(total).toArray());
    ch.n = ch.n.map(n => new V3(...n).transformDirection(total).toArray());
  }
  tc.detach(); S.sel = -1;
  rebuildPart(); fitView();
}
function updatePartUI() {
  const P = S.part;
  if (!P) { $('partInfo').textContent = 'No part loaded.'; return; }
  const s = P.box.getSize(new V3());
  const vol = P.man ? P.man.volume() : null;
  $('partInfo').innerHTML = '';
  const t = document.createElement('div');
  t.textContent = `${P.name} · ${fmt(s.x)} × ${fmt(s.y)} × ${fmt(s.z)} mm` + (vol ? ` · ${fmt(vol / 1000)} cm³` : ' · not watertight');
  $('partInfo').append(t);
  $('orientInfo').textContent = `${P.orientNote ? P.orientNote + ' ' : ''}Print height ${fmt(s.z)} mm, footprint ${fmt(s.x)} × ${fmt(s.y)} mm. Build direction is up (+Z).`;
  const mx = Math.max(s.x, s.y, s.z), w = $('unitWarn');
  if (mx < 15) { w.hidden = false; w.textContent = `Only ${fmt(mx)} mm across. If it was drawn in inches, scale ×25.4.`; $('scaleIn').value = 25.4; }
  else if (mx > 2000) { w.hidden = false; w.textContent = `${fmt(mx / 1000)} m across. If it was in microns or wrong units, scale it down.`; $('scaleIn').value = 0.001; }
  else w.hidden = true;
}
function fitView() {
  if (!S.part) return;
  const b = S.part.box, c = b.getCenter(new V3()), r = b.getSize(new V3()).length() / 2;
  const d = r / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 1.05;
  camera.position.copy(c).add(new V3(0.9, -1.4, 0.9).normalize().multiplyScalar(d));
  camera.near = d / 100; camera.far = d * 20; camera.updateProjectionMatrix();
  orbit.target.copy(c); orbit.update();
}

// ---------- loading ----------
let occtP = null;
function loadOcct() {
  if (!occtP) occtP = Promise.all([import('occt-import-js'), import('occt-import-js/dist/occt-import-js.wasm?url')])
    .then(([m, w]) => (m.default || m)({ locateFile: () => w.default }))
    .catch(e => { occtP = null; throw e; });
  return occtP;
}
async function readCad(buf, ext) {
  busy(true, 'Starting STEP reader…');
  const occt = await loadOcct();
  busy(true, 'Meshing CAD model…');
  return later(() => {
    const params = { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0004, angularDeflection: 0.25 };
    const res = ext === 'igs' || ext === 'iges' ? occt.ReadIgesFile(new Uint8Array(buf), params) : occt.ReadStepFile(new Uint8Array(buf), params);
    if (!res || !res.success) throw new Error('The STEP reader could not read this file.');
    const gs = res.meshes.filter(m => m.index && m.index.array.length).map(m => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(m.attributes.position.array, 3));
      g.setIndex(Array.from(m.index.array));
      return ingest(g);
    });
    if (!gs.length) throw new Error('No solid bodies found in that file.');
    return { raw: gs.length > 1 ? mergeGeometries(gs) : gs[0], bodies: gs.length };
  });
}
async function loadFile(file) {
  busy(true, 'Loading ' + file.name + '…');
  try {
    const buf = await file.arrayBuffer();
    const ext = file.name.split('.').pop().toLowerCase();
    let cad = null;
    if (['step', 'stp', 'igs', 'iges'].includes(ext)) cad = await readCad(buf, ext);
    await later(() => {
      let raw;
      if (cad) raw = cad.raw;
      else if (ext === 'stl') raw = ingest(new STLLoader().parse(buf));
      else if (ext === '3mf') {
        const grp = new ThreeMFLoader().parse(buf); grp.updateMatrixWorld(true);
        const gs = []; grp.traverse(o => { if (o.isMesh) gs.push(ingest(o.geometry.clone().applyMatrix4(o.matrixWorld))); });
        if (!gs.length) throw new Error('No meshes in that 3MF.');
        raw = gs.length > 1 ? mergeGeometries(gs) : gs[0];
      } else throw new Error('Use a STEP, STL or 3MF file.');
      setPart(raw, file.name);
      const tris = (raw.getAttribute('position').count / 3).toLocaleString('en');
      toast(cad ? `Loaded ${file.name}: ${cad.bodies} bod${cad.bodies > 1 ? 'ies' : 'y'}, meshed to ${tris} triangles.` : `Loaded ${file.name}: ${tris} triangles.`);
    });
  } catch (e) { toast('Could not load: ' + e.message, true); }
  busy(false);
}
function demoPart() {
  const { cube, cylinder, hull, union } = Manifold;
  const corners = [[-34, -14], [34, -14], [-34, 14], [34, 14]].map(([x, y]) => cylinder(16, 6, 6, 48).translate([x, y, 0]));
  const plate = hull(corners);
  const boss = cylinder(30, 12, 12, 72).translate([25, 0, 0]);
  const holes = union([[-28, -10], [-28, 10]].map(([x, y]) => cylinder(40, 2.75, 2.75, 40).translate([x, y, -5])));
  const rib = cube([20, 6, 14]).translate([0, -3, 16]);
  const body = union([plate, boss, rib.hull()]).subtract(holes);
  const raw = ingest(meshToGeo(body));
  [plate, boss, holes, rib, body, ...corners].forEach(m => m.delete());
  setPart(raw, 'demo-bracket.stl');
  const ch = makeChannel([-40, 0, 8], [-1, 0, 0], [25, 0, 30], [0, 0, 1]);
  ch.pts.splice(1, ch.pts.length - 2, [-14, 0, 7], [16, 0, 9]);
  S.channels.push(ch); S.active = 0; changed();
}

// ---------- channels ----------
function makeChannel(p0, n0, p1, n1) {
  return { name: 'Channel ' + (S.channels.length + 1), d: 6, prof: 'tear', flare: 0.8, minBend: 8, pocket: { on: false, d: 12, depth: 4 }, pts: [p0, p1], n: [n0, n1] };
}
function insideAt(p) {
  const P = S.part; if (!P) return false;
  const ray = new THREE.Ray(p.clone(), new V3(0.5774, 0.5803, 0.5745).normalize());
  const hits = P.bvh.raycast(ray, THREE.DoubleSide);
  return hits.length % 2 === 1;
}
function autoWaypoint(p0, n0, p1, n1) {
  const a = new V3(...p0), b = new V3(...p1), na = new V3(...n0), nb = new V3(...n1), L = a.distanceTo(b);
  const cands = [0.3, 0.2, 0.1, 0].map(k => a.clone().addScaledVector(na, -L * k).add(b.clone().addScaledVector(nb, -L * k)).multiplyScalar(0.5));
  let best = null, bd = -1;
  for (const c of cands) if (insideAt(c)) { const d = S.part.bvh.closestPointToPoint(c).distance; if (d > bd) { bd = d; best = c; } }
  return best ? best.toArray() : null;
}
function curveFor(ch) {
  const P = ch.pts.map(a => new V3(...a));
  const n0 = new V3(...ch.n[0]), n1 = new V3(...ch.n[1]), ext = Math.max(ch.d, 3);
  return new THREE.CatmullRomCurve3([P[0].clone().addScaledVector(n0, ext), ...P, P.at(-1).clone().addScaledVector(n1, ext)], false, 'centripetal');
}
function profile(ch) {
  const M = 28, out = [];
  if (ch.prof === 'tear') {
    for (let k = 0; k < M - 1; k++) { const a = THREE.MathUtils.degToRad(135 + 270 * k / (M - 2)); out.push([Math.cos(a), Math.sin(a)]); }
    out.push([0, Math.SQRT2]);
  } else for (let k = 0; k < M; k++) { const a = 2 * Math.PI * k / M; out.push([Math.cos(a), Math.sin(a)]); }
  return out;
}
function analyse(ch) {
  const curve = curveFor(ch), L = curve.getLength();
  const step = Math.max(0.25, Math.min(ch.d, 8) * 0.4);
  const N = Math.min(500, Math.max(30, Math.ceil(L / step)));
  const C = curve.getSpacedPoints(N);
  const p0 = new V3(...ch.pts[0]), p1 = new V3(...ch.pts.at(-1));
  let iE = 0, iX = N, dE = Infinity, dX = Infinity;
  C.forEach((c, i) => { const a = c.distanceTo(p0), b = c.distanceTo(p1); if (a < dE) { dE = a; iE = i; } if (b < dX) { dX = b; iX = i; } });
  if (iX < iE) [iE, iX] = [iX, iE];
  const ds = L / N, r0 = ch.d / 2, flen = Math.max(0.6, ch.flare * 1.6);
  const prof = profile(ch), rings = [], T = [], R = [], U = [];
  let prevU = null;
  for (let i = 0; i <= N; i++) {
    const t = curve.getTangentAt(i / N).normalize(); T.push(t);
    let u = UP.clone().addScaledVector(t, -t.dot(UP));
    if (u.length() < 0.35) u = prevU ? prevU.clone().addScaledVector(t, -t.dot(prevU)) : new V3(1, 0, 0).addScaledVector(t, -t.x);
    u.normalize(); prevU = u; U.push(u);
    const s = new V3().crossVectors(t, u).normalize();
    const sIn = (i - iE) * ds, sOut = (iX - i) * ds;
    let r = r0;
    if (sIn < 0 || sOut < 0) r = r0 + ch.flare;
    else { const e = Math.min(sIn, sOut); if (e < flen) r = r0 + ch.flare * (1 - e / flen); }
    R.push(r);
    rings.push(prof.map(([x, y]) => C[i].clone().addScaledVector(s, x * r).addScaledVector(u, y * r)));
  }
  // checks
  const P = S.part, wall = new Array(N + 1).fill(null), skip = Math.ceil((ch.d * 0.75 + flen) / ds);
  let minWall = Infinity, minWallAt = -1, breaks = 0, overhang = 0;
  if (P) {
    for (let i = iE + skip; i <= iX - skip; i++) {
      const c = C[i];
      if (!insideAt(c)) { wall[i] = -1; breaks++; continue; }
      const hit = P.bvh.closestPointToPoint(c);
      const dir = hit.point.clone().sub(c).normalize();
      let re = R[i];
      if (ch.prof === 'tear') { const k = dir.dot(U[i]); if (k > 0.7071) re = R[i] * (1 + (Math.SQRT2 - 1) * (k - 0.7071) / 0.2929); }
      const w = hit.distance - re; wall[i] = w;
      if (w < minWall) { minWall = w; minWallAt = i; }
      if (w < 0) breaks++;
    }
  }
  if (ch.prof === 'round' && ch.d > 5) for (let i = iE; i < iX; i++) if (Math.abs(T[i].z) < 0.7071) overhang += ds;
  let minBend = Infinity;
  const k = Math.max(1, Math.round(Math.max(ch.d, 2) / ds));
  for (let i = iE + k; i <= iX - k; i++) {
    const a = C[i - k], b = C[i], c = C[i + k];
    const A = a.distanceTo(b), B = b.distanceTo(c), Cc = a.distanceTo(c);
    const area = new V3().subVectors(b, a).cross(new V3().subVectors(c, a)).length() / 2;
    if (area > 1e-9) minBend = Math.min(minBend, A * B * Cc / (4 * area));
  }
  const len = (iX - iE) * ds;
  return { curve, N, C, rings, wall, iE, iX, minWall, minWallAt, breaks, overhang, minBend, len, ok: P ? (breaks ? 'bad' : minWall < S.minWall ? 'bad' : minWall < 2 * S.minWall || minBend < ch.minBend ? 'thin' : 'ok') : 'end' };
}
function wallColor(w) {
  if (w === null) return COL.end;
  if (w < S.minWall) return COL.bad;
  if (w < 2 * S.minWall) return COL.thin;
  return COL.ok;
}
function tubePreview(ch, A, isActive) {
  const M = A.rings[0].length, n = A.rings.length;
  const pos = new Float32Array(n * M * 3), col = new Float32Array(n * M * 3), idx = [];
  for (let i = 0; i < n; i++) {
    const c = wallColor(A.wall[i]);
    for (let j = 0; j < M; j++) { const v = A.rings[i][j], o = (i * M + j) * 3; pos[o] = v.x; pos[o + 1] = v.y; pos[o + 2] = v.z; col[o] = c.r; col[o + 1] = c.g; col[o + 2] = c.b; }
    if (i < n - 1) for (let j = 0; j < M; j++) { const a = i * M + j, b = i * M + (j + 1) % M, c2 = a + M, d = b + M; idx.push(a, c2, b, b, c2, d); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(idx); g.computeVertexNormals();
  const m = new THREE.Mesh(g, isActive ? tubeMat : tubeMatDim); m.renderOrder = 1;
  return m;
}
function refreshChannels() {
  tubeGroup.children.forEach(m => m.geometry.dispose()); tubeGroup.clear();
  S.results = S.channels.map(ch => analyse(ch));
  const showCut = $('showCut').checked && S.cut;
  S.channels.forEach((ch, i) => {
    const m = tubePreview(ch, S.results[i], i === S.active); m.userData.ch = i; m.visible = !showCut; tubeGroup.add(m);
  });
  const ch = S.channels[S.active];
  if (tc.dragging) {
    const line = markGroup.children.find(o => o.isLine);
    if (line && ch) { line.geometry.setFromPoints(ch.pts.map(p => new V3(...p))); line.computeLineDistances(); }
    renderLists(); return;
  }
  markGroup.children.forEach(m => m.geometry && m.geometry.dispose()); markGroup.clear();
  if (ch && !showCut) {
    const sz = S.part ? S.part.box.getSize(new V3()).length() : 100;
    const r = Math.max(sz * 0.008, ch.d * 0.32);
    ch.pts.forEach((p, i) => {
      const end = i === 0 || i === ch.pts.length - 1;
      const mat = new THREE.MeshBasicMaterial({ color: i === S.sel ? 0xffd23f : end ? 0xff6a1a : 0xffffff, depthTest: false });
      const s = new THREE.Mesh(new THREE.SphereGeometry(r * (i === S.sel ? 1.25 : 1), 20, 14), mat);
      s.position.set(...p); s.renderOrder = 10; s.userData.pt = i; markGroup.add(s);
    });
    const lg = new THREE.BufferGeometry().setFromPoints(ch.pts.map(p => new V3(...p)));
    const line = new THREE.Line(lg, new THREE.LineDashedMaterial({ color: 0xffffff, dashSize: r, gapSize: r * 0.8, depthTest: false, transparent: true, opacity: 0.7 }));
    line.computeLineDistances(); line.renderOrder = 9; markGroup.add(line);
    if (S.sel >= 0 && S.sel < ch.pts.length) tc.attach(markGroup.children[S.sel]);
  }
  if (tc.object && !tc.object.parent) tc.detach();
  renderLists();
}
function endDrag() {
  const ch = S.channels[S.active];
  if (ch && S.part && (S.sel === 0 || S.sel === ch.pts.length - 1)) {
    const p = new V3(...ch.pts[S.sel]);
    const hit = S.part.bvh.closestPointToPoint(p);
    ch.pts[S.sel] = hit.point.toArray();
    ch.n[S.sel === 0 ? 0 : 1] = faceNormal(hit.faceIndex, p, hit.point).toArray();
  }
  changed();
}
function faceNormal(fi, from, at) {
  const g = S.part.geom, ix = g.index.array, pos = g.getAttribute('position');
  const a = new V3().fromBufferAttribute(pos, ix[fi * 3]), b = new V3().fromBufferAttribute(pos, ix[fi * 3 + 1]), c = new V3().fromBufferAttribute(pos, ix[fi * 3 + 2]);
  const n = new V3().subVectors(b, a).cross(new V3().subVectors(c, a)).normalize();
  const probe = at.clone().addScaledVector(n, 0.05);
  if (insideAt(probe)) n.negate();
  return n;
}
function changed() {
  if (S.cut) clearCut(true);
  dirty(); setHint(); syncSettings();
}

// ---------- panel rendering ----------
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }
function renderLists() {
  $('chList').innerHTML = S.channels.map((ch, i) => {
    const A = S.results[i];
    return `<li class="${i === S.active ? 'on' : ''}" data-i="${i}"><span class="dot ${A ? A.ok : ''}"></span><span class="nm">${esc(ch.name)}</span><span class="meta">Ø${fmt(ch.d)} · ${A ? fmt(A.len, 0) : '–'} mm</span><button class="x" data-del="${i}" title="Delete channel" aria-label="Delete ${esc(ch.name)}">×</button></li>`;
  }).join('') || '<li class="muted" style="cursor:default">No channels yet.</li>';
  const ch = S.channels[S.active], A = S.results[S.active], L = [];
  if (!S.part) L.push(['end', 'Load a part to run checks.']);
  else if (!ch) L.push(['end', 'Add a channel to check it.']);
  else {
    if (A.breaks) L.push(['bad', `Breaks out of the part in <b>${A.breaks}</b> spots. Drag the waypoints inward.`]);
    else if (isFinite(A.minWall)) L.push([A.minWall < S.minWall ? 'bad' : A.minWall < 2 * S.minWall ? 'thin' : 'ok', `Thinnest wall <b>${fmt(A.minWall)} mm</b> (min ${fmt(S.minWall)})`]);
    else L.push(['end', 'Route too short to check walls.']);
    if (isFinite(A.minBend)) L.push([A.minBend < ch.minBend ? 'thin' : 'ok', `Tightest bend <b>R${fmt(A.minBend)} mm</b> (min R${fmt(ch.minBend)})`]);
    else L.push(['ok', 'Straight run, no bends']);
    if (ch.prof === 'round' && A.overhang > 0) L.push(['thin', `Round roof unsupported over <b>${fmt(A.overhang, 0)} mm</b>. Teardrop avoids this.`]);
    else L.push(['ok', ch.prof === 'tear' ? 'Teardrop roof prints without supports' : 'Round channel is small or steep enough to bridge']);
    L.push(['end', `Length <b>${fmt(A.len)} mm</b> inside the part`]);
  }
  if (S.part && S.part.man) {
    const v = S.part.man.volume() / 1000;
    let t = `Part <b>${fmt(v)} cm³</b>, about <b>${fmt(v * S.density)} g</b> solid`;
    if (S.cut) { const v2 = S.cut.man.volume() / 1000; t += `<br>After cut <b>${fmt(v2)} cm³</b>, about <b>${fmt(v2 * S.density)} g</b>`; }
    L.push(['end', t]);
  } else if (S.part) L.push(['bad', 'Mesh is not watertight: cutting is disabled. Repair it and reload.']);
  $('checks').innerHTML = L.map(([k, t]) => `<li><span class="dot ${k}"></span><span>${t}</span></li>`).join('');
}
function syncSettings() {
  const ch = S.channels[S.active];
  $('chSettings').classList.toggle('disabled', !ch);
  const has = !!S.part;
  ['bFlat', 'bAuto', 'rX', 'rY', 'rZ', 'bScale', 'bNew', 'bSave'].forEach(id => $(id).disabled = !has);
  $('bCut').disabled = !(has && S.part.man && S.channels.length);
  ['eStl', 'e3mf', 'eTube'].forEach(id => $(id).disabled = !S.cut);
  $('showCut').disabled = !S.cut;
  $('bUndo').disabled = !undoStack.length; $('bRedo').disabled = !redoStack.length;
  $('mwIn').value = S.minWall; $('dnIn').value = S.density;
  if (!ch) { $('chTitle').textContent = 'Channel'; return; }
  $('chTitle').textContent = ch.name;
  $('dIn').value = ch.d; $('flIn').value = ch.flare; $('mbIn').value = ch.minBend;
  $('pkOn').checked = ch.pocket.on; $('pkD').value = ch.pocket.d; $('pkH').value = ch.pocket.depth;
  $('pkBox').classList.toggle('disabled', !ch.pocket.on);
  document.querySelectorAll('[data-prof]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.prof === ch.prof)));
  document.querySelectorAll('#dChips button').forEach(b => b.classList.toggle('on', +b.dataset.d === ch.d));
  $('bDelWp').disabled = !(S.sel > 0 && S.sel < ch.pts.length - 1);
}
$('dChips').innerHTML = [3, 4, 5, 6, 8, 10, 12].map(d => `<button type="button" data-d="${d}">${d}</button>`).join('');

// ---------- cutting ----------
function clearCut(stale) {
  if (S.cut) { S.cut.man.delete(); S.cut.tubes.delete(); scene.remove(S.cut.mesh); S.cut.mesh.geometry.dispose(); S.cut = null; }
  $('showCut').checked = false; $('cutInfo').textContent = stale ? 'Route changed. Cut again to update.' : '';
  applyView();
}
function meshToGeo(man) {
  const m = man.getMesh(), np = m.numProp, vp = m.vertProperties;
  const pos = new Float32Array((vp.length / np) * 3);
  for (let i = 0, j = 0; i < vp.length; i += np, j += 3) { pos[j] = vp[i]; pos[j + 1] = vp[i + 1]; pos[j + 2] = vp[i + 2]; }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setIndex(new THREE.BufferAttribute(new Uint32Array(m.triVerts), 1));
  g.computeVertexNormals(); return g;
}
function circle(c, n, r, M = 40) {
  const a = Math.abs(n.z) < 0.9 ? UP : new V3(1, 0, 0);
  const u = new V3().crossVectors(n, a).normalize(), v = new V3().crossVectors(n, u);
  const out = []; for (let k = 0; k < M; k++) { const t = 2 * Math.PI * k / M; out.push(c.clone().addScaledVector(u, Math.cos(t) * r).addScaledVector(v, Math.sin(t) * r).toArray()); }
  return out;
}
function tubeManifold(ch, A) {
  const parts = [];
  for (let i = 0; i < A.rings.length - 1; i++) parts.push(Manifold.hull([...A.rings[i], ...A.rings[i + 1]].map(v => [v.x, v.y, v.z])));
  if (ch.pocket.on) [0, 1].forEach(e => {
    const p = new V3(...(e ? ch.pts.at(-1) : ch.pts[0])), n = new V3(...ch.n[e]);
    parts.push(Manifold.hull([...circle(p.clone().addScaledVector(n, 2), n, ch.pocket.d / 2), ...circle(p.clone().addScaledVector(n, -ch.pocket.depth), n, ch.pocket.d / 2)]));
  });
  const u = Manifold.union(parts); parts.forEach(p => p.delete());
  return u;
}
async function doCut() {
  if (!S.part || !S.part.man || !S.channels.length) return;
  busy(true, 'Cutting channels…');
  await later(() => {
    try {
      const t0 = performance.now();
      const tubesEach = S.channels.map((ch, i) => tubeManifold(ch, S.results[i] || analyse(ch)));
      const tubes = Manifold.union(tubesEach); tubesEach.forEach(t => t.delete());
      const res = S.part.man.subtract(tubes);
      clearCut();
      const mesh = new THREE.Mesh(meshToGeo(res), cutMat); scene.add(mesh);
      S.cut = { man: res, tubes, mesh };
      $('showCut').checked = true;
      $('cutInfo').textContent = `Cut ${S.channels.length} channel${S.channels.length > 1 ? 's' : ''} in ${fmt((performance.now() - t0) / 1000)} s. Removed ${fmt((S.part.man.volume() - res.volume()) / 1000, 2)} cm³.`;
      applyView(); dirty(); syncSettings();
    } catch (e) { toast('Cut failed: ' + e.message, true); }
  });
  busy(false);
}

// ---------- view ----------
function applyView() {
  const xr = $('xray').checked, showCut = $('showCut').checked && S.cut;
  partMat.opacity = xr ? 0.28 : 1; partMat.depthWrite = !xr;
  cutMat.transparent = xr; cutMat.opacity = xr ? 0.4 : 1; cutMat.depthWrite = !xr;
  if (S.part && S.part.mesh) S.part.mesh.visible = !showCut;
  if (S.cut) S.cut.mesh.visible = !!showCut;
  const ax = $('secAx').value;
  if (ax && S.part) {
    const b = S.part.box, t = +$('secPos').value;
    const lo = b.min[ax], hi = b.max[ax];
    clip.normal.set(ax === 'x' ? -1 : 0, ax === 'y' ? -1 : 0, ax === 'z' ? -1 : 0); clip.constant = lo + (hi - lo) * t;
    partMat.clippingPlanes = [clip]; cutMat.clippingPlanes = [clip];
  } else { partMat.clippingPlanes = []; cutMat.clippingPlanes = []; }
  partMat.needsUpdate = true; cutMat.needsUpdate = true;
  dirty(); setHint();
}

// ---------- export ----------
function download(data, name, type) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([data], { type })); a.download = name;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function stlBinary(man) {
  const m = man.getMesh(), np = m.numProp, vp = m.vertProperties, tv = m.triVerts, n = tv.length / 3;
  const buf = new ArrayBuffer(84 + n * 50), dv = new DataView(buf);
  new Uint8Array(buf, 0, 80).set(strToU8('Wire channel tool export'.padEnd(80, ' ')));
  dv.setUint32(80, n, true);
  const a = new V3(), b = new V3(), c = new V3(), nn = new V3();
  for (let i = 0; i < n; i++) {
    const g = k => new V3(vp[tv[i * 3 + k] * np], vp[tv[i * 3 + k] * np + 1], vp[tv[i * 3 + k] * np + 2]);
    a.copy(g(0)); b.copy(g(1)); c.copy(g(2));
    nn.subVectors(b, a).cross(new V3().subVectors(c, a)).normalize();
    let o = 84 + i * 50;
    for (const v of [nn, a, b, c]) { dv.setFloat32(o, v.x, true); dv.setFloat32(o + 4, v.y, true); dv.setFloat32(o + 8, v.z, true); o += 12; }
  }
  return buf;
}
function threeMF(man, name) {
  const m = man.getMesh(), np = m.numProp, vp = m.vertProperties, tv = m.triVerts, nv = vp.length / np;
  const vs = []; for (let i = 0; i < nv; i++) vs.push(`<vertex x="${vp[i * np].toFixed(4)}" y="${vp[i * np + 1].toFixed(4)}" z="${vp[i * np + 2].toFixed(4)}"/>`);
  const ts = []; for (let i = 0; i < tv.length; i += 3) ts.push(`<triangle v1="${tv[i]}" v2="${tv[i + 1]}" v3="${tv[i + 2]}"/>`);
  const model = `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Title">${esc(name)}</metadata><resources><object id="1" type="model"><mesh><vertices>${vs.join('')}</vertices><triangles>${ts.join('')}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
  return zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/3dmodel.model': strToU8(model)
  });
}
const baseName = () => (S.part ? S.part.name.replace(/\.[^.]+$/, '') : 'part').replace(/[^\w\- ]+/g, '_');

// ---------- picking ----------
const raycaster = new THREE.Raycaster(); raycaster.firstHitOnly = true;
let down = null;
renderer.domElement.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener('pointerup', e => {
  if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5 || tc.dragging) { down = null; return; }
  down = null; click(e);
});
function rayFrom(e) {
  const r = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
}
function surfaceHit() {
  if (!S.part) return null;
  const h = raycaster.intersectObject(S.part.mesh, false)[0]; if (!h) return null;
  const n = h.face.normal.clone(); if (n.dot(raycaster.ray.direction) > 0) n.negate();
  return { p: h.point.clone(), n: n.normalize() };
}
function click(e) {
  rayFrom(e);
  if (S.mode === 'entry' || S.mode === 'exit' || S.mode === 'flat') {
    const h = surfaceHit(); if (!h) { toast('Click on the part itself.'); return; }
    if (S.mode === 'flat') { S.mode = 'idle'; hoverDisc.visible = false; S.part.orientNote = 'Picked face is on the bed.'; applyDelta(new THREE.Matrix4().makeRotationFromQuaternion(new THREE.Quaternion().setFromUnitVectors(h.n, new V3(0, 0, -1)))); setHint(); return; }
    if (S.mode === 'entry') { S.pending = h; S.mode = 'exit'; setHint(); return; }
    pushUndo();
    const a = S.pending, p0 = a.p.toArray(), n0 = a.n.toArray(), p1 = h.p.toArray(), n1 = h.n.toArray();
    if (S.repick >= 0 && S.channels[S.repick]) {
      const ch = S.channels[S.repick]; ch.pts[0] = p0; ch.pts[ch.pts.length - 1] = p1; ch.n = [n0, n1];
      if (ch.pts.length === 2) { const w = autoWaypoint(p0, n0, p1, n1); if (w) ch.pts.splice(1, 0, w); }
    } else {
      const ch = makeChannel(p0, n0, p1, n1), w = autoWaypoint(p0, n0, p1, n1);
      if (w) ch.pts.splice(1, 0, w);
      S.channels.push(ch); S.active = S.channels.length - 1;
    }
    S.repick = -1; S.mode = 'idle'; S.pending = null; S.sel = -1; tc.detach(); changed();
    return;
  }
  const mk = raycaster.intersectObjects(markGroup.children.filter(o => o.isMesh), false)[0];
  if (mk) { S.sel = mk.object.userData.pt; tc.detach(); changed(); return; }
  const tb = raycaster.intersectObjects(tubeGroup.children, false)[0];
  if (tb && tb.object.userData.ch !== S.active) { S.active = tb.object.userData.ch; S.sel = -1; tc.detach(); changed(); return; }
  if (S.sel >= 0) { S.sel = -1; tc.detach(); changed(); }
}
S.repick = -1;

// ---------- wiring ----------
$('fPart').addEventListener('change', e => { const f = e.target.files[0]; if (f) loadFile(f); e.target.value = ''; });
$('bDemo').addEventListener('click', demoPart);
$('bNew').addEventListener('click', () => { S.mode = 'entry'; S.repick = -1; S.sel = -1; tc.detach(); setHint(); });
$('bRepick').addEventListener('click', () => { if (S.active < 0) return; S.mode = 'entry'; S.repick = S.active; S.sel = -1; tc.detach(); setHint(); });
$('bFlat').addEventListener('click', () => { S.mode = 'flat'; S.sel = -1; tc.detach(); setHint(); });
$('bAuto').addEventListener('click', autoFlat);
renderer.domElement.addEventListener('pointermove', e => {
  if (S.mode !== 'flat' || !S.part) { hoverDisc.visible = false; return; }
  rayFrom(e); const h = surfaceHit();
  if (!h) { hoverDisc.visible = false; return; }
  const r = S.part.box.getSize(new V3()).length() * 0.07;
  hoverDisc.scale.setScalar(r); hoverDisc.position.copy(h.p).addScaledVector(h.n, 0.05);
  hoverDisc.quaternion.setFromUnitVectors(new V3(0, 0, 1), h.n); hoverDisc.visible = true;
});
const rot = (ax) => { if (S.part) S.part.orientNote = ''; applyDelta(new THREE.Matrix4().makeRotationAxis(new V3(ax === 'x' ? 1 : 0, ax === 'y' ? 1 : 0, ax === 'z' ? 1 : 0), Math.PI / 2)); };
$('rX').addEventListener('click', () => rot('x')); $('rY').addEventListener('click', () => rot('y')); $('rZ').addEventListener('click', () => rot('z'));
$('bScale').addEventListener('click', () => { const k = +$('scaleIn').value; if (!(k > 0)) return toast('Scale must be above zero.', true); applyDelta(new THREE.Matrix4().makeScale(k, k, k)); toast(`Scaled ×${k}.`); });
$('chList').addEventListener('click', e => {
  const del = e.target.closest('[data-del]');
  if (del) { pushUndo(); S.channels.splice(+del.dataset.del, 1); S.active = Math.min(S.active, S.channels.length - 1); S.sel = -1; tc.detach(); changed(); return; }
  const li = e.target.closest('li[data-i]'); if (li) { S.active = +li.dataset.i; S.sel = -1; tc.detach(); changed(); }
});
function setCh(fn) { const ch = S.channels[S.active]; if (!ch) return; pushUndo(); fn(ch); changed(); }
$('dChips').addEventListener('click', e => { const b = e.target.closest('[data-d]'); if (b) setCh(ch => ch.d = +b.dataset.d); });
const num = (id, fn, min = 0) => $(id).addEventListener('change', e => { const v = +e.target.value; if (!(v >= min)) { syncSettings(); return; } setCh(ch => fn(ch, v)); });
num('dIn', (ch, v) => ch.d = Math.max(0.5, v), 0.5); num('flIn', (ch, v) => ch.flare = v); num('mbIn', (ch, v) => ch.minBend = v);
num('pkD', (ch, v) => ch.pocket.d = v, 0.5); num('pkH', (ch, v) => ch.pocket.depth = v, 0.1);
$('pkOn').addEventListener('change', e => setCh(ch => ch.pocket.on = e.target.checked));
document.querySelectorAll('[data-prof]').forEach(b => b.addEventListener('click', () => setCh(ch => ch.prof = b.dataset.prof)));
$('mwIn').addEventListener('change', e => { const v = +e.target.value; if (v > 0) { S.minWall = v; dirty(); } });
$('dnIn').addEventListener('change', e => { const v = +e.target.value; if (v > 0) { S.density = v; dirty(); } });
$('bAddWp').addEventListener('click', () => setCh(ch => {
  const A = S.results[S.active] || analyse(ch);
  const idx = ch.pts.map(p => { const v = new V3(...p); let bi = 0, bd = Infinity; A.C.forEach((c, i) => { const d = c.distanceTo(v); if (d < bd) { bd = d; bi = i; } }); return bi; });
  let gi = 0, gl = -1; for (let i = 0; i < idx.length - 1; i++) if (idx[i + 1] - idx[i] > gl) { gl = idx[i + 1] - idx[i]; gi = i; }
  ch.pts.splice(gi + 1, 0, A.C[Math.round((idx[gi] + idx[gi + 1]) / 2)].toArray()); S.sel = gi + 1; tc.detach();
}));
function delPoint() { const ch = S.channels[S.active]; if (!ch || !(S.sel > 0 && S.sel < ch.pts.length - 1)) return; setCh(c => { c.pts.splice(S.sel, 1); S.sel = -1; tc.detach(); }); }
$('bDelWp').addEventListener('click', delPoint);
$('bCut').addEventListener('click', doCut);
$('eStl').addEventListener('click', () => S.cut && download(stlBinary(S.cut.man), baseName() + '_channels.stl', 'model/stl'));
$('e3mf').addEventListener('click', () => S.cut && download(threeMF(S.cut.man, baseName()), baseName() + '_channels.3mf', 'model/3mf'));
$('eTube').addEventListener('click', () => S.cut && download(stlBinary(S.cut.tubes), baseName() + '_tubes.stl', 'model/stl'));
['xray', 'showCut', 'secAx'].forEach(id => $(id).addEventListener('change', applyView));
$('secPos').addEventListener('input', applyView);
$('bUndo').addEventListener('click', undo); $('bRedo').addEventListener('click', redo); $('bFit').addEventListener('click', fitView);
$('bSave').addEventListener('click', () => {
  if (!S.part) return;
  download(JSON.stringify({ app: 'wire-channel-tool', v: 1, part: S.part.name, xf: S.part.xf.elements, minWall: S.minWall, density: S.density, channels: S.channels }, null, 1), baseName() + '_channels.json', 'application/json');
});
$('fProj').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const o = JSON.parse(await f.text());
    if (o.app !== 'wire-channel-tool') throw new Error('Not a wire channel project.');
    if (!S.part) { toast(`Open the part first (${o.part}), then open the project.`, true); return; }
    if (o.part !== S.part.name) toast(`Project was made for ${o.part}; applying it to ${S.part.name}.`);
    pushUndo();
    S.part.xf.fromArray(o.xf); S.minWall = o.minWall || 1.2; S.density = o.density || 1.08;
    S.channels = o.channels || []; S.active = S.channels.length ? 0 : -1; S.sel = -1; tc.detach();
    rebuildPart(); fitView(); toast('Project opened.');
  } catch (err) { toast('Could not open project: ' + err.message, true); }
});
addEventListener('keydown', e => {
  if (e.target.closest('input,select,textarea')) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redo(); }
  else if (k === 'delete' || k === 'backspace') delPoint();
  else if (k === 'escape') { hoverDisc.visible = false; S.mode = 'idle'; S.pending = null; S.repick = -1; S.sel = -1; tc.detach(); changed(); }
  else if (k === 'f') fitView();
});
['dragenter', 'dragover'].forEach(t => view.addEventListener(t, e => { e.preventDefault(); view.classList.add('dragging'); }));
['dragleave', 'drop'].forEach(t => view.addEventListener(t, e => { e.preventDefault(); view.classList.remove('dragging'); }));
view.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) loadFile(f); });

// ---------- boot ----------
(async () => {
  busy(true, 'Starting geometry engine…');
  try {
    wasm = await Module({ locateFile: () => wasmUrl });
    wasm.setup(); Manifold = wasm.Manifold;
    resize(); demoPart(); fitView();
  } catch (e) { toast('Geometry engine failed to start: ' + e.message, true); }
  busy(false); setHint(); syncSettings();
  window.__wct = { S, Manifold, doCut, analyse, camera, stlBinary, threeMF, loadFile, toScreen: (x, y, z) => { const v = new V3(x, y, z).project(camera), r = renderer.domElement.getBoundingClientRect(); return [r.left + (v.x + 1) / 2 * r.width, r.top + (1 - v.y) / 2 * r.height]; } };
})();
