// Train Logistics Puzzle — three.js client.
// Renders the engine's JSON state over WebSocket. No game logic here.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { Sky } from 'three/addons/objects/Sky.js';

// TEMP: capture the first runtime error during setup (visuals phase 1 debug)
window.addEventListener('error', e => {
  window.__setupErr = String(e.message) + ' @app.js:' + e.lineno + ':' + e.colno;
}, { once: false });

// ---------- setup ----------
// VISUAL TUNING KNOBS — these four lines control the whole look.
//   golden hour: elevation 12-22, warm sun.  midday: elevation 55-75, sun 0xfff2e0.
//   night:       elevation -6 (below horizon), exposure 1.2, bloom strength up.
const SUN_ELEVATION = 46;     // degrees above the horizon (low = long dramatic shadows)
const SUN_AZIMUTH   = 145;    // compass direction of the sun
const EXPOSURE      = 0.66;   // tone-mapping exposure (lower = moodier)
const BLOOM         = { strength: 0.38, radius: 0.55, threshold: 0.80 };

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xc9d6e8); // fallback; the Sky mesh covers this

const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 1, 60000);
camera.position.set(900, 1400, 1800);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = EXPOSURE;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
document.body.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(900, 0, 800);
controls.enableDamping = true;

// ---------- sky + sun ----------
const sky = new Sky();
sky.scale.setScalar(30000);
scene.add(sky);
const skyU = sky.material.uniforms;
skyU.turbidity.value = 3.5;
skyU.rayleigh.value = 1.2;
skyU.mieCoefficient.value = 0.005;
skyU.mieDirectionalG.value = 0.8;
const sunDir = new THREE.Vector3();
{
  const phi = THREE.MathUtils.degToRad(90 - SUN_ELEVATION);
  const theta = THREE.MathUtils.degToRad(SUN_AZIMUTH);
  sunDir.setFromSphericalCoords(1, phi, theta);
  skyU.sunPosition.value.copy(sunDir);
}

// PBR environment map from the sky (reflections + ambient light on metals)
const pmrem = new THREE.PMREMGenerator(renderer);
pmrem.compileEquirectangularShader();
{
  const envScene = new THREE.Scene();
  envScene.add(sky);                          // temporarily reparent the sky
  scene.environment = pmrem.fromScene(envScene).texture;
  scene.add(sky);                             // move it back into the world
}
// Dim the image-based ambient so the sun keeps contrast (avoids a washed-out look)
scene.environmentIntensity = 0.32;

// Haze that matches the horizon
scene.fog = new THREE.Fog(0xc9d6e8, 5000, 16000);

// ---------- lighting ----------
// Warm sun, matched to the sky position, casting soft shadows
const dir = new THREE.DirectionalLight(0xffd9a0, 3.6);
dir.position.copy(sunDir).multiplyScalar(4000);
dir.castShadow = true;
dir.shadow.mapSize.set(4096, 4096);
dir.shadow.camera.near = 500;
dir.shadow.camera.far = 12000;
// Tight, camera-following frustum => crisp shadows around the point of interest
const SHADOW_EXTENT = 1100;
dir.shadow.camera.left = -SHADOW_EXTENT;
dir.shadow.camera.right = SHADOW_EXTENT;
dir.shadow.camera.top = SHADOW_EXTENT;
dir.shadow.camera.bottom = -SHADOW_EXTENT;
dir.shadow.bias = -0.0004;
dir.shadow.normalBias = 0.03;
scene.add(dir);
scene.add(dir.target);

// Keep the shadow frustum centred on whatever the player is looking at
function updateShadowCamera() {
  dir.target.position.copy(controls.target);
  dir.position.copy(controls.target).addScaledVector(sunDir, 4000);
  dir.target.updateMatrixWorld();
}
updateShadowCamera();

// Cool sky fill + warm ground bounce (kept low so the sun stays dominant)
const hemi = new THREE.HemisphereLight(0xbdd4f0, 0x4a4234, 0.15);
scene.add(hemi);

// ---------- landscape: rolling Postman-Pat hills, trees and tunnels ----------
// Deterministic value noise — the same map always grows the same hills (no
// Math.random in world gen, so reloads and replays look identical).
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash2(ix, iz, seed) {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 144665)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vnoise(x, z, seed) {
  const ix = Math.floor(x), iz = Math.floor(z);
  const fx = x - ix, fz = z - iz;
  const sx = fx * fx * (3 - 2 * fx), sz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz, seed), b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed), d = hash2(ix + 1, iz + 1, seed);
  return a + (b - a) * sx + (c - a) * sz + (a - b - c + d) * sx * sz;
}
function fbm(x, z, seed, oct) {
  let v = 0, amp = 0.5, f = 1;
  for (let i = 0; i < oct; i++) { v += amp * vnoise(x * f, z * f, seed + i * 101); f *= 2.07; amp *= 0.48; }
  return v;
}
function smoothstep(e0, e1, x) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}
function distToSeg(px, pz, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz;
  let t = l2 > 0 ? ((px - ax) * dx + (pz - az) * dz) / l2 : 0;
  t = Math.min(1, Math.max(0, t));
  return Math.hypot(px - (ax + t * dx), pz - (az + t * dz));
}

// Distance-to-railway helper: 0 on track/station pads, growing away from them.
// The terrain keeps a flat corridor along the network and only rolls into hills
// beyond — and since the landscape is rebuilt on every map change, freshly laid
// track always gets its own cutting carved for it.
function railDistFactory(map) {
  const posOf = new Map();
  for (const n of (map && map.nodes) || []) posOf.set(n.id, n.pos);
  const segs = [];
  for (const e of (map && map.edges) || []) {
    const a = posOf.get(e.a), b = posOf.get(e.b);
    if (a && b) segs.push([a[0], a[1], b[0], b[1]]);
  }
  const nodes = ((map && map.nodes) || []).map((n) => n.pos);
  return function (x, z) {
    let d = Infinity;
    for (const s of segs) d = Math.min(d, distToSeg(x, z, s[0], s[1], s[2], s[3]));
    for (const p of nodes) d = Math.min(d, Math.max(0, Math.hypot(x - p[0], z - p[1]) - 90));
    return d;
  };
}

const TERRAIN_W = 12000, TERRAIN_H = 9000, TERRAIN_SX = 168, TERRAIN_SZ = 126;
// Picture-book greens: deep hollows -> saturated mid-grass -> sun-bleached tops.
const C_HOLLOW = new THREE.Color(0x47702f);
const C_GRASS = new THREE.Color(0x6aa63f);
const C_TOP = new THREE.Color(0xa3c95e);
const C_PATCH = new THREE.Color(0xbdbf62);

function hillHeight(x, z, d) {
  const mask = smoothstep(170, 820, d);
  const big = fbm(x / 950 + 11.3, z / 950 - 7.1, 7, 3);
  const small = fbm(x / 300 - 3.7, z / 300 + 5.9, 13, 2);
  return mask * (big * 330 + small * 55 - 85);
}

function makeMeadowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 512, 512);
  const rnd = mulberry32(99);
  for (let i = 0; i < 6000; i++) {
    const v = (215 + rnd() * 40) | 0;
    ctx.fillStyle = `rgba(${v},${v},${(v * 0.92) | 0},${(0.1 + rnd() * 0.25).toFixed(2)})`;
    ctx.fillRect(rnd() * 512, rnd() * 512, 1 + rnd() * 3, 1 + rnd() * 3);
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(64, 48);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return t;
}

// The terrain mesh persists for the page lifetime (so the __ts debug hook keeps
// pointing at it); every map rebuild swaps in freshly displaced geometry.
const ground = new THREE.Mesh(
  new THREE.BufferGeometry(),
  new THREE.MeshStandardMaterial({ map: makeMeadowTexture(), vertexColors: true, roughness: 1, metalness: 0 })
);
ground.receiveShadow = true;
ground.userData.noShadowCast = true; // hills shade via their normals; the 4k shadow frustum stays for props
scene.add(ground);

function buildTerrainGeometry(map) {
  const dist = railDistFactory(map);
  const geo = new THREE.PlaneGeometry(TERRAIN_W, TERRAIN_H, TERRAIN_SX, TERRAIN_SZ);
  geo.rotateX(-Math.PI / 2); // bake the rotation: positions are already world XZ
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const col = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const h = map ? hillHeight(x, z, dist(x, z)) : 0;
    pos.setY(i, h);
    const t = Math.min(1, Math.max(0, (h + 70) / 300));
    col.copy(C_HOLLOW).lerp(C_GRASS, Math.min(1, t * 1.7)).lerp(C_TOP, Math.max(0, t - 0.55) * 1.8);
    // Two-scale dry-meadow patches read as farm fields from above.
    const patch = fbm(x / 420 + 3.1, z / 420 - 1.7, 29, 2);
    if (patch > 0.54) col.lerp(C_PATCH, Math.min(0.65, (patch - 0.54) * 2.2));
    const field = fbm(x / 760 - 6.3, z / 760 + 2.9, 53, 2);
    if (field > 0.55) col.lerp(C_PATCH, Math.min(0.5, (field - 0.55) * 1.8));
    colors[i * 3] = col.r; colors[i * 3 + 1] = col.g; colors[i * 3 + 2] = col.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  return geo;
}

// ---------- trees: instanced, deterministically scattered over the hills ----------
const landscapeProps = { trees: [], tunnels: [] };

function disposeProps(list) {
  for (const o of list) {
    scene.remove(o);
    o.traverse((m) => {
      if (m.geometry) m.geometry.dispose();
      const mats = m.material ? (Array.isArray(m.material) ? m.material : [m.material]) : [];
      for (const mm of mats) mm.dispose();
    });
    if (o.dispose) o.dispose(); // InstancedMesh instance buffers
  }
  list.length = 0;
}

function buildTrees(map) {
  if (!map) return;
  const dist = railDistFactory(map);
  const rnd = mulberry32(((((map.nodes.length * 7919 + map.edges.length * 104729) >>> 0) + 12345) | 0));
  const placed = [];
  const scatter = (count, spacing, minRail) => {
    const out = [];
    let guard = count * 50;
    while (out.length < count && guard-- > 0) {
      const x = (rnd() - 0.5) * (TERRAIN_W - 500);
      const z = (rnd() - 0.5) * (TERRAIN_H - 500);
      if (dist(x, z) < minRail) continue;
      // Grove clustering: a slow density noise makes copses and clearings
      // instead of a uniform sprinkling — more storybook, less confetti.
      if (fbm(x / 620 + 9.2, z / 620 - 4.4, 41, 2) < 0.38) continue;
      let ok = true;
      for (const p of placed) {
        const dx = p[0] - x, dz = p[1] - z;
        if (dx * dx + dz * dz < spacing * spacing) { ok = false; break; }
      }
      if (!ok) continue;
      placed.push([x, z]);
      out.push([x, hillHeight(x, z, dist(x, z)) - 1.5, z, 1.05 + rnd() * 0.95, rnd()]);
    }
    return out;
  };
  const broadleaf = scatter(460, 78, 260);
  const firs = scatter(320, 78, 260);
  if (!broadleaf.length && !firs.length) return;

  const trunkGeo = new THREE.CylinderGeometry(0.9, 1.4, 8, 6);
  const leafGeo = new THREE.IcosahedronGeometry(6.4, 1);
  const firGeo = new THREE.ConeGeometry(5.2, 12, 7);
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6b4a2f, roughness: 1 });
  const leafMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 });
  const firMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 });

  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const v = new THREE.Vector3();
  const sc = new THREE.Vector3();
  const col = new THREE.Color();

  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, broadleaf.length + firs.length);
  const leaves = new THREE.InstancedMesh(leafGeo, leafMat, Math.max(1, broadleaf.length));
  const cones = new THREE.InstancedMesh(firGeo, firMat, Math.max(1, firs.length));
  let ti = 0;
  broadleaf.forEach((p, i) => {
    const [x, y, z, s, r] = p;
    q.setFromAxisAngle(up, r * 6.283);
    m4.compose(v.set(x, y + 4 * s, z), q, sc.set(s, s, s));
    trunks.setMatrixAt(ti++, m4);
    const cs = s * (0.9 + r * 0.35);
    m4.compose(v.set(x, y + 11 * s, z), q, sc.set(cs, s * (0.85 + r * 0.3), cs));
    leaves.setMatrixAt(i, m4);
    col.setHSL(0.25 + (r - 0.5) * 0.05, 0.55, 0.34 + r * 0.18);
    leaves.setColorAt(i, col);
  });
  firs.forEach((p, i) => {
    const [x, y, z, s, r] = p;
    q.setFromAxisAngle(up, r * 6.283);
    m4.compose(v.set(x, y + 4 * s, z), q, sc.set(s * 0.8, s, s * 0.8));
    trunks.setMatrixAt(ti++, m4);
    const fs = s * (0.9 + r * 0.45);
    m4.compose(v.set(x, y + 5 * s + 6 * fs, z), q, sc.set(fs, fs, fs));
    cones.setMatrixAt(i, m4);
    col.setHSL(0.32 + (r - 0.5) * 0.04, 0.45, 0.24 + r * 0.12);
    cones.setColorAt(i, col);
  });
  trunks.instanceMatrix.needsUpdate = true;
  leaves.instanceMatrix.needsUpdate = true;
  cones.instanceMatrix.needsUpdate = true;
  scene.add(trunks, leaves, cones);
  landscapeProps.trees.push(trunks, leaves, cones);
}

// ---------- tunnels: grassy mounds with stone portals on the longest straights ----------
function buildTunnels(map) {
  if (!map) return;
  const posOf = new Map();
  for (const n of map.nodes) posOf.set(n.id, n.pos);
  const cityNodes = new Set((map.cities || []).map((c) => c.station));
  const cands = [];
  for (const e of map.edges) {
    const a = posOf.get(e.a), b = posOf.get(e.b);
    if (!a || !b) continue;
    if (cityNodes.has(e.a) || cityNodes.has(e.b)) continue; // keep station plazas clear
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 300) continue;
    const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
    let clear = true;
    for (const n of map.nodes) { // portals must not swallow junctions
      if (n.id === e.a || n.id === e.b) continue;
      if (Math.hypot(n.pos[0] - mx, n.pos[1] - mz) < 220) { clear = false; break; }
    }
    if (!clear) continue;
    cands.push({ ax: a[0], az: a[1], bx: b[0], bz: b[1], len, mx, mz });
  }
  cands.sort((p, q2) => q2.len - p.len);
  const picked = [];
  for (const c of cands) {
    if (picked.length >= 2) break;
    if (picked.every((p) => Math.hypot(p.mx - c.mx, p.mz - c.mz) >= 340)) picked.push(c);
  }
  if (!picked.length) return;

  const moundGeo = new THREE.SphereGeometry(1, 26, 16);
  const ringGeo = new THREE.TorusGeometry(14.6, 3, 10, 30);
  const collarGeo = new THREE.CylinderGeometry(16.5, 16.5, 18, 20, 1, true);
  const moundMat = new THREE.MeshStandardMaterial({ color: 0x5f9440, roughness: 1 });
  const stoneMat = new THREE.MeshStandardMaterial({ color: 0x9a9484, roughness: 0.95 });
  const collarMat = new THREE.MeshStandardMaterial({ color: 0x8f8878, roughness: 0.95, side: THREE.DoubleSide });
  const boreMat = new THREE.MeshStandardMaterial({ color: 0x181818, roughness: 1, side: THREE.DoubleSide });

  for (const c of picked) {
    const g = new THREE.Group();
    g.position.set(c.mx, 0, c.mz);
    g.rotation.y = Math.atan2(c.bx - c.ax, c.bz - c.az); // local +Z = travel direction

    // The tunnel scales to its edge: bore ≈ 62% of the edge length. The mound
    // stops 10 short of each mouth and a stone collar (18 long) bridges from
    // the hillside out past the bore end, so the only thing visible through
    // the portal is the recessed dark bore — never the green hillshell.
    const boreLen = Math.min(232, Math.max(150, c.len * 0.62));
    const mound = new THREE.Mesh(moundGeo, moundMat);
    mound.scale.set(58, 46, boreLen / 2 - 10);
    g.add(mound);

    const bore = new THREE.Mesh(new THREE.CylinderGeometry(13.5, 13.5, boreLen, 22, 1, true), boreMat);
    bore.rotation.x = Math.PI / 2;
    bore.position.y = 9; // bore spans y -4.5..22.5 — rails and train fit inside
    bore.userData.noShadowCast = true; // no shadow band across the track
    g.add(bore);

    for (const sgn of [-1, 1]) {
      const collar = new THREE.Mesh(collarGeo, collarMat);
      collar.rotation.x = Math.PI / 2;
      collar.position.set(0, 9, sgn * (boreLen / 2 - 7)); // spans 18: seated in the hill, mouth proud of it
      collar.userData.noShadowCast = true;
      g.add(collar);
      const ring = new THREE.Mesh(ringGeo, stoneMat);
      ring.position.set(0, 9, sgn * (boreLen / 2)); // rim ring at the collar mouth
      g.add(ring);
    }
    scene.add(g);
    landscapeProps.tunnels.push(g);
  }
}

function buildLandscape(map) {
  disposeProps(landscapeProps.trees);
  disposeProps(landscapeProps.tunnels);
  const geo = buildTerrainGeometry(map);
  ground.geometry.dispose();
  ground.geometry = geo;
  buildTrees(map);
  buildTunnels(map);
}
buildLandscape(null); // flat meadow while the first snapshot is in flight

// Grid for scale (subtle build cue, dimmed now that we have real lighting)
const grid = new THREE.GridHelper(4000, 40, 0x3a5a7c, 0x2a4258);
grid.position.set(900, 0.1, 800);
grid.material.transparent = true;
grid.material.opacity = 0.3;
grid.userData.noShadowCast = true;
scene.add(grid);

// ---------- post-processing ----------
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(
  new THREE.Vector2(innerWidth, innerHeight),
  BLOOM.strength, BLOOM.radius, BLOOM.threshold
);
composer.addPass(bloom);
composer.addPass(new OutputPass());

// ---------- world objects ----------
const world = { map: null, mapSig: null, edgeMeshes: new Map(), nodeMeshes: new Map(), cityMeshes: new Map(), signalMeshes: new Map(), trainMeshes: new Map(), sidingMeshes: new Map() };

// Map node (x, y) -> three.js position (y becomes z, height 2).
const nodePos = n => new THREE.Vector3(n.pos[0], 2, n.pos[1]);

// ---------- model loading ----------
const gltf = new GLTFLoader();
const modelCache = {};
function loadModel(url) {
  return modelCache[url] ??= new Promise((res, rej) =>
    gltf.load(url, g => res(g.scene), undefined, rej));
}
function spawnModel(url, parent, place) {
  loadModel(url).then(tpl => {
    const m = tpl.clone(true);
    if (place) place(m);
    parent.add(m);
  }).catch(e => console.error(e));
}
function goodIcon(parent, good, x, y, z) {
  spawnModel(`/models/goods_${good.toLowerCase()}.glb`, parent, m => {
    m.scale.setScalar(2.5);
    m.updateMatrixWorld(true);
    const b = new THREE.Box3().setFromObject(m);
    m.position.set(x, y - b.min.y, z);
  });
}

const GOOD_COLORS = { Coal: 0x555555, Steel: 0x8899aa, Food: 0x55cc55, Timber: 0xb08040 };
const GOOD_LABELS = { Coal: 'Coal', Steel: 'Steel', Food: 'Food', Timber: 'Timber' };

function labelSprite(text, color = '#cfe3ff', scale = 60) {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 64;
  const ctx = c.getContext('2d');
  ctx.font = 'bold 36px system-ui';
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 128, 32);
  const tex = new THREE.CanvasTexture(c);
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false }));
  spr.scale.set(scale, scale / 4, 1);
  return spr;
}

// A sprite whose text can be redrawn in place (used for the cargo manifest).
function makeLabel() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 64;
  const ctx = c.getContext('2d');
  const tex = new THREE.CanvasTexture(c);
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false }));
  spr.scale.set(48, 12, 1);
  let last = null;
  spr.setText = txt => {
    if (txt === last) return;
    last = txt;
    ctx.clearRect(0, 0, 256, 64);
    ctx.font = 'bold 30px system-ui';
    ctx.fillStyle = '#ffd9a0';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(txt, 128, 32);
    tex.needsUpdate = true;
  };
  return spr;
}

function clearWorld() {
  for (const m of [...world.edgeMeshes.values(), ...world.nodeMeshes.values(),
                   ...world.cityMeshes.values(), ...world.signalMeshes.values(),
                   ...world.trainMeshes.values(), ...world.sidingMeshes.values()]) scene.remove(m);
  world.edgeMeshes.clear(); world.nodeMeshes.clear(); world.cityMeshes.clear();
  world.signalMeshes.clear(); world.trainMeshes.clear(); world.sidingMeshes.clear();
}

// A small quantity label (e.g. "×4") shown above a supply/demand pip so the
// player can see *how much* a city produces / wants, not just which goods.
function qtyLabel(text, color = '#ffd9a0') {
  const c = document.createElement('canvas');
  c.width = 96; c.height = 48;
  const ctx = c.getContext('2d');
  ctx.font = 'bold 34px system-ui';
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 48, 24);
  const tex = new THREE.CanvasTexture(c);
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false }));
  spr.scale.set(20, 10, 1);
  return spr;
}

// Build static geometry from the map (called once per NewGame).
function buildMap(map) {
  clearWorld();
  buildLandscape(map); // hills, trees and tunnels follow the network shape
  // edges
  const nodePos = id => {
    const n = map.nodes.find(n => n.id === id);
    return new THREE.Vector3(n.pos[0], 2, n.pos[1]);
  };

  for (const e of map.edges) {
    const a = nodePos(e.a), b = nodePos(e.b);
    const len = a.distanceTo(b);
    const g = new THREE.Group();

    // Frame: yaw-only rotation — local +Z runs along the track, +Y is up,
    // +X is lateral. (The old setFromUnitVectors(Y, dir) frame ran +Y along
    // the track, which left the Z-modeled rails standing vertical on
    // north-south edges and buried under the bed on east-west ones.)
    g.position.copy(a).add(b).multiplyScalar(0.5).setY(2);
    g.rotation.y = Math.atan2(b.x - a.x, b.z - a.z);

    // Raised track bed (dark, factorio-style track foundation)
    const bed = new THREE.Mesh(
      new THREE.CylinderGeometry(4, 4, len, 8),
      new THREE.MeshStandardMaterial({ color: 0x4a4238, roughness: 1 })
    );
    bed.rotation.x = Math.PI / 2; // cylinder axis Y → Z (along the track)
    g.add(bed);

    // Wooden sleepers on top of the bed
    const sleeperMat = new THREE.MeshStandardMaterial({ color: 0x6b4a2a, roughness: 1 });
    const nS = Math.max(2, Math.floor(len / 15));
    for (let i = 0; i < nS; i++) {
      const s = new THREE.Mesh(new THREE.BoxGeometry(9, 1, 1.8), sleeperMat);
      s.position.set(0, 4.3, -len / 2 + 5 + (i * (len - 10)) / (nS - 1)); // proud of the bed
      g.add(s);
    }

    // Two steel rails on top of the sleepers (low-profile: rail top ≈ world 6.9,
    // so trains at y=6 read as seated on the rails)
    const railMat = new THREE.MeshStandardMaterial({ color: 0xc2ced8, roughness: 0.3, metalness: 0.7 });
    for (const side of [-2.2, 2.2]) {
      const r = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.9, len), railMat);
      r.position.set(side, 4.45, 0);
      g.add(r);
    }

    g.userData.tag = { kind: 'edge', id: e.id };
    scene.add(g);
    world.edgeMeshes.set(e.id, g);
  }

  for (const n of map.nodes) {
    const mat = new THREE.MeshStandardMaterial({ color: 0x5a5248, roughness: 1 });
    const m = new THREE.Mesh(new THREE.SphereGeometry(8, 14, 10), mat);
    m.position.set(n.pos[0], 2, n.pos[1]);
    m.userData.tag = { kind: 'node', id: n.id };
    scene.add(m);
    world.nodeMeshes.set(n.id, m);
  }

  for (const c of map.cities) {
    const g = new THREE.Group();
    g.userData.tag = { kind: 'city', id: c.id };
    // Flat gray concrete pad (Factorio-style ground)
    const base = new THREE.Mesh(
      new THREE.BoxGeometry(100, 5, 100),
      new THREE.MeshStandardMaterial({ color: 0x8a887e, roughness: 1 })
    );
    base.position.y = 2.5;
    g.add(base);
    // Station model on the pad
    spawnModel('/models/station.glb', g, m => { m.position.set(-28, 5, 0); });
    // Factorio-green fence around the station
    const fenceMat = new THREE.MeshStandardMaterial({ color: 0x5cb85c, roughness: 0.8 });
    const fs = 14;
    for (const [dx, dz] of [[-fs, -fs], [fs, -fs], [-fs, fs], [fs, fs]]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 5, 8), fenceMat);
      post.position.set(-28 + dx, 7.5, dz);
      g.add(post);
    }
    for (const [w, d, px, pz] of [[2 * fs, 1, 0, -fs], [2 * fs, 1, 0, fs], [1, 2 * fs, -fs, 0], [1, 2 * fs, fs, 0]]) {
      const bar = new THREE.Mesh(new THREE.BoxGeometry(w, 0.5, d), fenceMat);
      bar.position.set(-28 + px, 9.8, pz);
      g.add(bar);
    }
    // Supply/demand pips
    const pips = new THREE.Group();
    let i = 0;
    for (const [good, qty] of c.supply) {
      const pip = new THREE.Mesh(new THREE.BoxGeometry(14, 14, 14),
        new THREE.MeshStandardMaterial({ color: GOOD_COLORS[good] }));
      pip.position.set((i - c.supply.length / 2) * 20, 12, -20);
      g.add(pip); i++;
      goodIcon(g, good, pip.position.x, 19, pip.position.z);
      const ql = qtyLabel(`×${qty}`, '#cfe3ff');
      ql.position.set(pip.position.x, 27, pip.position.z);
      g.add(ql);
    }
    i = 0;
    for (const [good, qty] of c.demand) {
      const pip = new THREE.Mesh(new THREE.BoxGeometry(14, 14, 14),
        new THREE.MeshStandardMaterial({ color: GOOD_COLORS[good], emissive: GOOD_COLORS[good], emissiveIntensity: 0.25 }));
      pip.position.set((i - c.demand.length / 2) * 20, 12, 20);
      g.add(pip); i++;
      goodIcon(g, good, pip.position.x, 19, pip.position.z);
      const ql = qtyLabel(`×${qty}`, '#ffd9a0');
      ql.position.set(pip.position.x, 27, pip.position.z);
      g.add(ql);
    }
    const label = labelSprite(c.name);
    label.position.y = 34;
    g.add(label);
    const n = map.nodes.find(n => n.id === c.station);
    g.position.set(n.pos[0], 0, n.pos[1]);
    scene.add(g);
    world.cityMeshes.set(c.id, g);
  }
}

// ---------- dynamic update (per snapshot) ----------
let lastState = null;
// Economy variability (ADR 0020): watch the city supply/demand quantities so
// the client can surface the engine's periodic re-roll. Pure observation of
// state — no rules owned here.
let lastEconomySig = null;
function economySig(s) {
  return (s.map.cities || [])
    .map(c => c.name + ':' +
      c.supply.map(p => p[1]).join('/') + '|' +
      c.demand.map(p => p[1]).join('/'))
    .join(';');
}

// Broken-route onset detection: the engine parks a train silently when its
// route has no track ahead (e.g. the player deleted the track under a
// running route), so the client watches for the transition and toasts once
// per onset — diffed against the previous snapshot, not per tick. The first
// snapshot after a page load only records the state (a route that was
// already broken before the page opened must not toast).
let lastBroken = null; // Map<train id, target node> | null
function checkBrokenRoutes(s) {
  const now = new Map();
  for (const t of s.trains) {
    const hop = brokenRouteHop(t, s.map);
    if (hop != null) now.set(t.id, hop);
  }
  if (lastBroken !== null) {
    for (const [id, hop] of now) {
      if (!lastBroken.has(id)) {
        sfx.error();
        toast(`Train ${id} route broken — no track to node ${hop}. Rebuild the track (it resumes on its own) or re-route it.`, 'bad');
      }
    }
  }
  lastBroken = now;
}
function updateState(s) {
  const prev = lastState;
  lastState = s;
  if (prev && s.money > prev.money) onDelivery(s, prev, s.money - prev.money);
  // Rebuild the map when the graph changes: player-built track adds nodes
  // and edges with new ids, while the map id itself never changes.
  const sig = s.map.nodes.map(n => n.id).join(',') + '|' + s.map.edges.map(e => e.id).join(',');
  if (!world.map || world.mapSig !== sig) {
    clearGhosts();
    buildMap(s.map);
    world.map = s.map;
    world.mapSig = sig;
  }

  // Sidings: a short spur track off the main line + a marker at the dead-end.
  // A parked train (in_siding) sits at the end node; we tint the marker.
  for (const sd of (s.sidings ?? [])) {
    let m = world.sidingMeshes.get(sd.id);
    if (!m) {
      const node = s.map.nodes.find(n => n.id === sd.node);
      const end = s.map.nodes.find(n => n.id === sd.end_node);
      if (!node || !end) continue;
      const a = new THREE.Vector3(node.pos[0], 2, node.pos[1]);
      const b = new THREE.Vector3(end.pos[0], 2, end.pos[1]);
      const len = a.distanceTo(b);
      m = new THREE.Group();
      // The spur track bed (lighter than the main line to read as a branch).
      const bed = new THREE.Mesh(
        new THREE.CylinderGeometry(3, 3, len, 8),
        new THREE.MeshStandardMaterial({ color: 0x6b5a44, roughness: 1 })
      );
      bed.position.copy(a).lerp(b, 0.5);
      bed.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
      m.add(bed);
      // A distinct marker at the dead-end (a factorio-orange post + lamp).
      const post = new THREE.Mesh(
        new THREE.CylinderGeometry(0.7, 0.7, 8, 8),
        new THREE.MeshStandardMaterial({ color: 0x2a2f36, roughness: 0.9 })
      );
      post.position.copy(b).setY(6);
      m.add(post);
      const lamp = new THREE.Mesh(
        new THREE.SphereGeometry(1.6, 12, 12),
        new THREE.MeshStandardMaterial({ color: 0xff9933, emissive: 0xff9933, emissiveIntensity: 0.8 })
      );
      lamp.position.copy(b).setY(10.5);
      m.add(lamp);
      m.userData.lamp = lamp;
      m.userData.endNode = sd.end_node;
      scene.add(m);
      world.sidingMeshes.set(sd.id, m);
    }
    // Tint the marker: orange when free, green when a train is parked in it.
    const occupied = s.trains.some(t => t.in_siding === sd.node);
    const col = occupied ? 0x22cc44 : 0xff9933;
    m.userData.lamp.material.color.setHex(col);
    m.userData.lamp.material.emissive.setHex(col);
  }

  // Signals
  for (const sig of s.signals) {
    let m = world.signalMeshes.get(sig.id);
    if (!m) {
      const from = s.map.nodes.find(n => n.id === sig.from);
      const to = s.map.nodes.find(n => n.id === sig.to);
      m = new THREE.Group();
      // Factorio-style signal: small post beside the track, cube head, glowing lamp.
      const dir = new THREE.Vector3(to.pos[0] - from.pos[0], 0, to.pos[1] - from.pos[1]).normalize();
      const side = new THREE.Vector3(-dir.z, 0, dir.x);
      const pos = new THREE.Vector3(from.pos[0], 0, from.pos[1]).addScaledVector(side, 9);
      const post = new THREE.Mesh(
        new THREE.CylinderGeometry(0.8, 0.8, 9, 8),
        new THREE.MeshStandardMaterial({ color: 0x2a2f36, roughness: 0.9 })
      );
      post.position.y = 4.5;
      m.add(post);
      const head = new THREE.Mesh(
        new THREE.BoxGeometry(3, 3, 3),
        new THREE.MeshStandardMaterial({ color: 0x22262c, roughness: 0.7 })
      );
      head.position.y = 9.5;
      m.add(head);
      const lamp = new THREE.Mesh(
        new THREE.SphereGeometry(1.4, 12, 12),
        new THREE.MeshStandardMaterial({ color: 0x22cc44, emissive: 0x22cc44, emissiveIntensity: 0.9 })
      );
      lamp.position.y = 12;
      m.add(lamp);
      m.userData.lamp = lamp;
      m.userData.tag = { kind: 'signal', id: sig.id };
      m.position.copy(pos);
      scene.add(m);
      world.signalMeshes.set(sig.id, m);
    }
    const col = sig.green ? 0x22cc44 : 0xcc2222;
    m.userData.lamp.material.color.setHex(col);
    m.userData.lamp.material.emissive.setHex(col);
  }

  // Trains
  for (const t of s.trains) {
    let m = world.trainMeshes.get(t.id);
    if (!m) {
      const model = new THREE.Group();
      spawnModel('/models/train.glb', model);
      m = model;
      const lbl = makeLabel();
      lbl.position.y = 14;
      m.add(lbl);
      m.userData.label = lbl;
      m.userData.tag = { kind: 'train', id: t.id };
      scene.add(m);
      world.trainMeshes.set(t.id, m);
    }
    // Position: interpolate along edge, or sit at node.
    // GLB base is y=0; track top is y=6 (track centre y=2, radius 4).
    let pos;
    if (t.edge != null) {
      const e = s.map.edges.find(e => e.id === t.edge);
      const a = s.map.nodes.find(n => n.id === e.a);
      const b = s.map.nodes.find(n => n.id === e.b);
      const va = new THREE.Vector3(a.pos[0], 6, a.pos[1]);
      const vb = new THREE.Vector3(b.pos[0], 6, b.pos[1]);
      pos = va.clone().lerp(vb, t.progress);
      m.lookAt(vb);
    } else {
      const n = s.map.nodes.find(n => n.id === t.node);
      pos = new THREE.Vector3(n.pos[0], 6, n.pos[1]);
    }
    m.position.copy(pos);
    // Cargo manifest above the train: what it's carrying, and load/capacity.
    const parts = t.cargo.map(([g, q]) => `${g} ×${q}`);
    const loaded = t.cargo.reduce((a, [, q]) => a + q, 0);
    m.userData.label.setText(
      `${parts.length ? parts.join('   ') : '— empty —'}   ${loaded}/${t.capacity}`
    );
  }

  // Drop meshes for trains/signals that no longer exist (e.g. after NewGame).
  for (const [id, mesh] of world.trainMeshes)
    if (!s.trains.some(t => t.id === id)) { mesh.removeFromParent(); world.trainMeshes.delete(id); }
  for (const [id, mesh] of world.signalMeshes)
    if (!s.signals.some(x => x.id === id)) { mesh.removeFromParent(); world.signalMeshes.delete(id); }

  // Economy re-roll detection: a change in the city supply/demand signature
  // means the engine just re-rolled the economy (every 20 s at 1x).
  const esig = economySig(s);
  if (lastEconomySig !== null && esig !== lastEconomySig) {
    document.getElementById('economy').textContent = s.tick;
    toast('Economy shifted', 'gold');
  }
  lastEconomySig = esig;

  // Broken-route onset toast (once per onset, see checkBrokenRoutes).
  checkBrokenRoutes(s);

  // HUD
  const st = s;
  document.getElementById('tick').textContent = st.tick;
  setTween(document.getElementById('score'), st.score);
  setTween(document.getElementById('money'), st.money);
  const green = st.signals.filter(x => x.green).length;
  const red = st.signals.length - green;
  document.getElementById('signals').textContent = `${green}g / ${red}r`;
  // Throughput: units delivered in the trailing 10 s window. The engine
  // sends score_window (score at the start of each of the last 100 ticks);
  // the client only does the display math.
  const win = st.score_window;
  const tp = win && win.length === 100 ? (st.score - win[0]) / 10 : 0;
  document.getElementById('throughput').innerHTML =
    `${tp.toFixed(1)} <small style="font-weight:400">u/10s</small>`;
  if (paused) {
    document.getElementById('pause-money').textContent = st.money;
    document.getElementById('pause-score').textContent = st.score;
  }
  if (tradeVisible) renderTradeBoard(s);
  if (fleetVisible) renderFleet(s);
}

// ---------- Trade board (the economy made visible) ----------
// Mirrors the engine's `SimState::trade_board()` (engine/src/scoring.rs,
// unit-tested). The client already receives the full SimState snapshot each
// tick, so it computes the same board locally — no extra round-trip.
// Goods are reported in the fixed canonical order Coal, Steel, Food, Timber.
const TRADE_GOODS = ['Coal', 'Steel', 'Food', 'Timber'];
let tradeVisible = false;

function computeTradeBoard(s) {
  const cities = s.map.cities;
  const global = TRADE_GOODS.map(good => {
    let supply = 0, demand = 0;
    for (const c of cities) {
      for (const [g, q] of c.supply) if (g === good) supply += q;
      for (const [g, q] of c.demand) if (g === good) demand += q;
    }
    return { good, total_supply: supply, total_demand: demand, net: supply - demand };
  });
  return { cities: cities.map(c => ({ id: c.id, name: c.name, station: c.station, supply: c.supply, demand: c.demand })), global };
}

function renderTradeBoard(s) {
  const el = document.getElementById('trade');
  if (!el) return;
  const board = computeTradeBoard(s);
  const rows = board.global.map(b => {
    const cls = b.net > 0 ? 'net-pos' : (b.net < 0 ? 'net-neg' : 'net-zero');
    const sign = b.net > 0 ? `+${b.net}` : (b.net < 0 ? `${b.net}` : '±0');
    return `<div class="row"><span>${b.good} <small>(${b.total_supply} / ${b.total_demand})</small></span><b class="${cls}">${sign}</b></div>`;
  }).join('');
  document.getElementById('trade-rows').innerHTML = rows;
}

document.getElementById('btn-trade').onclick = () => {
  sfx.click();
  tradeVisible = !tradeVisible;
  const b = document.getElementById('btn-trade');
  b.classList.toggle('paused', tradeVisible);
  document.getElementById('trade').classList.toggle('show', tradeVisible);
  if (tradeVisible && lastState) renderTradeBoard(lastState);
};

// ---------- Fleet (the fleet made visible, M2) ----------
// A read-only, derived view of the trains in the snapshot the client
// already receives each tick (mirrors the trade-board pattern). Lets the
// player manage the whole fleet at a glance instead of hovering each
// train: status, cargo, load/capacity, position, and — since the engine
// tracks per-train delivery revenue (`Train.earned`) — what each train has
// earned, so the player can see which trains pay for themselves and
// optimize the fleet. No rules owned here.
let fleetVisible = false;

function trainStatus(t, map) {
  // A broken route (no track to the next node — e.g. the player deleted the
  // track under a running route) takes precedence: the train is stranded,
  // not merely "routed". A parked train (in a siding) has BOTH edge and
  // in_siding set (EnterSiding puts it on the siding's dead-end edge), and
  // brokenRouteHop returns null for siding trains, so check in_siding
  // before 'moving' or it would be mislabelled.
  if (brokenRouteHop(t, map)) return 'broken';
  if (t.in_siding != null) return 'parked';
  if (t.edge != null) return 'moving';
  if (t.route && t.route.length > 0) return 'routed';
  return 'idle';
}

function trainPosition(t) {
  if (t.in_siding != null) return 'siding @ ' + t.in_siding;
  if (t.edge != null) return 'on edge ' + t.edge;
  return 'node ' + t.node;
}

function renderFleet(s) {
  const el = document.getElementById('fleet');
  if (!el) return;
  const trains = s.trains.slice().sort((a, b) => a.id - b.id);
  const summaryEl = document.getElementById('fleet-summary');
  const rowsEl = document.getElementById('fleet-rows');
  if (trains.length === 0) {
    summaryEl.textContent = '';
    rowsEl.innerHTML = '<div class="row"><span>No trains yet \u2014 <b>Buy train</b> (3)</span></div>';
    return;
  }
  const counts = { broken: 0, moving: 0, parked: 0, routed: 0, idle: 0 };
  for (const t of trains) counts[trainStatus(t, s.map)]++;
  summaryEl.innerHTML =
    trains.length + ' trains \u00b7 ' + counts.moving + ' moving \u00b7 ' +
    counts.parked + ' parked \u00b7 ' + counts.routed + ' routed \u00b7 ' +
    (counts.broken ? counts.broken + ' broken \u00b7 ' : '') +
    counts.idle + ' idle';
  rowsEl.innerHTML = trains.map(t => {
    const loaded = t.cargo.reduce((a, [, q]) => a + q, 0);
    const cargo = t.cargo.map(([g, q]) => g + '\u00d7' + q).join(' ') || '\u2014';
    const st = trainStatus(t, s.map);
    const hop = brokenRouteHop(t, s.map);
    return '<div class="row"><span>#' + t.id +
      ' <small class="fleet-' + st + '">' + st + '</small></span>' +
      '<b>' + cargo + ' \u00b7 ' + loaded + '/' + t.capacity + '</b></div>' +
      // Broken route: say *why* the train is stranded and what fixes it.
      (hop != null
        ? '<div class="row sub"><span class="fleet-broken">\u26a0 no track to node ' + hop +
          ' \u2014 rebuild the track (it resumes on its own) or re-route</span></div>'
        : '') +
      '<div class="row sub"><span>pos</span><span>' + trainPosition(t) + '</span></div>' +
      // Per-train revenue (gross delivery money since purchase, engine
      // `Train.earned`): the "does this train pay for itself" signal.
      '<div class="row sub"><span>earned</span><b style="color:var(--gold)">+' +
      (t.earned ?? 0) + '</b></div>';
  }).join('');
}

document.getElementById('btn-fleet').onclick = () => {
  sfx.click();
  fleetVisible = !fleetVisible;
  const b = document.getElementById('btn-fleet');
  b.classList.toggle('paused', fleetVisible);
  document.getElementById('fleet').classList.toggle('show', fleetVisible);
  if (fleetVisible && lastState) renderFleet(lastState);
};

// ---------- feedback: toasts, sound, floating text ----------
const toastsEl = document.getElementById('toasts');
function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  toastsEl.appendChild(el);
  while (toastsEl.children.length > 4) toastsEl.firstChild.remove();
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 350);
  }, 2400);
}

// Tiny synthesized blips (no audio assets). Context is created lazily on the
// first user gesture to satisfy browser autoplay policy.
const sfx = {
  ctx: null,
  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  },
  tone(freq, dur, type, vol, delay = 0) {
    const c = this.ensure();
    if (!c) return;
    const t0 = c.currentTime + delay;
    const o = c.createOscillator(), g = c.createGain();
    o.type = type;
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g);
    g.connect(c.destination);
    o.start(t0);
    o.stop(t0 + dur + 0.05);
  },
  click() { this.tone(660, 0.07, 'triangle', 0.1); },
  build() { this.tone(520, 0.09, 'sine', 0.14); this.tone(780, 0.12, 'sine', 0.11, 0.07); },
  error() { this.tone(180, 0.18, 'square', 0.07); },
  cash() { this.tone(660, 0.09, 'sine', 0.13); this.tone(880, 0.09, 'sine', 0.13, 0.08); this.tone(1100, 0.16, 'sine', 0.11, 0.16); },
};
renderer.domElement.addEventListener('pointerdown', () => sfx.ensure(), { once: true });

// Costs mirror the engine's economy (ADR 0007). The server is the
// authority on whether a build can be afforded: a rejected command is
// echoed back as a CmdError message and surfaced as a toast (ADR 0017).
const COSTS = { track: 20, signal: 50, siding: 80, train: 200 };

let deliveryCount = 0;
function onDelivery(s, prev, delta) {
  deliveryCount += 1;
  sfx.cash();
  const scoreDelta = s.score - prev.score;
  toast(`+${delta} funds · delivery complete${scoreDelta > 0 ? ` · +${scoreDelta} score` : ''}`, 'gold');
  // Pop a floating +N above the station the train just unloaded at.
  const t = s.trains.find(t => t.edge == null && s.map.cities.some(c => c.station === t.node));
  const n = t && s.map.nodes.find(n => n.id === t.node);
  if (n) addFloatText(new THREE.Vector3(n.pos[0], 14, n.pos[1]), `+${delta}`);
}

// Floating world text: rises and fades over ~1.3 s.
const floatTexts = [];
function addFloatText(pos, text, color = '#ffd9a0') {
  const c = document.createElement('canvas');
  c.width = 128; c.height = 64;
  const ctx = c.getContext('2d');
  ctx.font = 'bold 34px system-ui';
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 64, 32);
  const tex = new THREE.CanvasTexture(c);
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  spr.scale.set(40, 20, 1);
  spr.position.copy(pos);
  scene.add(spr);
  floatTexts.push({ spr, t: 0 });
}
function updateFloatTexts(dt) {
  for (let i = floatTexts.length - 1; i >= 0; i--) {
    const f = floatTexts[i];
    f.t += dt / 1.3;
    f.spr.position.y += dt * 35;
    f.spr.material.opacity = Math.max(0, 1 - f.t);
    if (f.t >= 1) {
      scene.remove(f.spr);
      f.spr.material.map.dispose();
      f.spr.material.dispose();
      floatTexts.splice(i, 1);
    }
  }
}

// Tween displayed counters (money/score) to their target values.
const tweens = new Map();
function setTween(el, target) {
  const cur = parseFloat(el.textContent) || 0;
  if (cur === target) { el.textContent = String(target); return; }
  tweens.set(el, { from: cur, to: target, t: 0 });
}
function updateTween(dt) {
  for (const [el, w] of tweens) {
    w.t = Math.min(1, w.t + dt / 0.4);
    const e = 1 - Math.pow(1 - w.t, 3);
    el.textContent = String(Math.round(w.from + (w.to - w.from) * e));
    if (w.t >= 1) tweens.delete(el);
  }
}

// ---------- websocket ----------
let ws = null;
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onmessage = ev => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg && msg.type === 'CmdError') {
        // A rejected command: the server (authority) tells us why.
        sfx.error();
        toast(msg.message, 'bad');
        return;
      }
      updateState(msg);
    } catch (e) { console.error(e); }
  };
  ws.onclose = () => setTimeout(connect, 1500);
  ws.onerror = () => ws.close();
}
function cmd(obj) { if (ws?.readyState === 1) ws.send(JSON.stringify(obj)); }

// ---------- HUD buttons ----------
let paused = false, speed = 1;
function setPaused(p) {
  if (paused === p) return;
  paused = p;
  cmd({ type: 'SetPaused', paused });
  const b = document.getElementById('btn-pause');
  b.textContent = p ? 'Resume' : 'Pause';
  b.classList.toggle('paused', p);
  document.getElementById('screen-pause').classList.toggle('show', p);
}
document.getElementById('btn-pause').onclick = () => { sfx.click(); setPaused(!paused); };
document.getElementById('btn-resume').onclick = () => { sfx.click(); setPaused(false); };
document.getElementById('btn-pause-reset').onclick = () => document.getElementById('btn-reset').click();
document.getElementById('btn-start').onclick = () => {
  sfx.click();
  document.getElementById('screen-start').classList.remove('show');
};
document.getElementById('btn-speed').onclick = () => {
  speed = speed >= 4 ? 1 : speed * 2;
  cmd({ type: 'SetSpeed', multiplier: speed });
  document.getElementById('btn-speed').textContent = `Speed ${speed}x`;
};
document.getElementById('btn-reset').onclick = () => {
  setMode('select');
  if (paused) setPaused(false);
  cmd({ type: 'NewGame', map_id: null });
  document.getElementById('screen-start').classList.add('show');
  toast('New game', 'good');
};
// Build a multi-lap out-and-back route that covers the train's whole
// connected track — the default map's north line *and* any network the
// player has built (the M2 sandbox loop). The engine parks a train forever
// when its route is exhausted, so we give it a closed walk that returns to
// its start and repeats N laps.
//
// The walk is produced by a DFS that records the actual traversal (including
// backtracking), so *every* consecutive pair of nodes is a real edge — which
// is exactly what the engine's SetRoute validation requires (no
// RouteDisconnected). The walk starts and ends at the train's node.
function buildLoopRoute(startNode, map, laps = 8) {
  if (!map) return null;
  const adj = new Map();
  for (const n of map.nodes) adj.set(n.id, []);
  for (const e of map.edges) {
    const a = adj.get(e.a), b = adj.get(e.b);
    if (a) a.push(e.b);
    if (b) b.push(e.a);
  }
  if (!adj.has(startNode)) return null;

  // DFS with backtracking: push a node when we first reach it, push its
  // parent when we backtrack. Every appended node is adjacent to the
  // previous one, so the result is a valid closed walk.
  // (Check `!== undefined`, NOT truthiness: node id 0 is falsy in JS, and a
  // branch whose only unvisited neighbour is node 0 must still be taken.)
  const walk = [startNode];
  const visited = new Set([startNode]);
  const stack = [startNode];
  while (stack.length) {
    const node = stack[stack.length - 1];
    const next = (adj.get(node) || []).find(id => !visited.has(id));
    if (next !== undefined) {
      visited.add(next);
      walk.push(next);
      stack.push(next);
    } else {
      stack.pop();
      if (stack.length) walk.push(stack[stack.length - 1]); // backtrack
    }
  }

  // Repeat the closed walk N laps. Each lap after the first drops its leading
  // node (== the previous lap's trailing node) so we never emit two identical
  // consecutive nodes (which the engine would reject as disconnected).
  const route = [];
  for (let l = 0; l < laps; l++) {
    route.push(...(l === 0 ? walk : walk.slice(1)));
  }
  return route;
}

// City route planner (M2): the targeted counterpart of buildLoopRoute.
// "Re-route to raise throughput" (DESIGN §2) means sending a train between
// two specific cities; clicking nodes one by one in Plan route mode is the
// slow way. This finds the shortest hop path (BFS, fewest hops, deterministic
// tie-break by edge order) from the train's node to a city's station over the
// current track, and returns it as a multi-lap out-and-back walk — the same
// lap pattern as buildLoopRoute, because the engine parks a train forever
// when its route is exhausted. A planning aid only: it sends the same
// SetRoute command, and the engine stays the authority on route validity.
function buildCityRoute(startNode, targetNode, map, laps = 8) {
  if (!map) return null;
  if (startNode === targetNode) return null; // degenerate: train already there
  const adj = new Map();
  for (const n of map.nodes) adj.set(n.id, []);
  for (const e of map.edges) { // iterated in edge-id order => deterministic
    const a = adj.get(e.a), b = adj.get(e.b);
    if (a) a.push(e.b);
    if (b) b.push(e.a);
  }
  // BFS: fewest hops; a node's parent is fixed at first discovery.
  const parent = new Map([[startNode, null]]);
  const queue = [startNode];
  let found = false;
  for (let qi = 0; qi < queue.length && !found; qi++) {
    const node = queue[qi];
    for (const nb of (adj.get(node) || [])) {
      if (parent.has(nb)) continue;
      parent.set(nb, node);
      if (nb === targetNode) { found = true; break; }
      queue.push(nb);
    }
  }
  if (!found) return null; // no track from here to the city
  // Reconstruct the path start -> target.
  const path = [];
  for (let n = targetNode; n != null; n = parent.get(n)) path.unshift(n);
  // Closed out-and-back walk: out to the city, back to the start. Every
  // consecutive pair is a real edge (forward path edges, then the same
  // edges in reverse), which is exactly what SetRoute validation requires.
  const walk = path.concat(path.slice(0, -1).reverse());
  // Repeat the closed walk N laps; each lap after the first drops its
  // leading node (== the previous lap's trailing node) so we never emit two
  // identical consecutive nodes.
  const route = [];
  for (let l = 0; l < laps; l++) {
    route.push(...(l === 0 ? walk : walk.slice(1)));
  }
  return route;
}

// Broken-route detection (M2): the client mirror of the engine's
// `SimState::broken_route_target` (engine/src/scoring.rs, unit-tested). A
// train's route is *broken* when it wants to advance (the route has a next
// node) but there is no track edge from its current node to that node —
// e.g. the player deleted the track under a running route (DeleteTrack only
// rejects while a train occupies the edge or an endpoint, so a route further
// along can be cut). The engine parks such a train at the cut silently;
// rebuilding the track lets it resume on its own. This is a derived view
// only — it changes no rule and owns no logic the engine does not already
// enforce (same pattern as the trade board). Returns the unreachable target
// node, or null when the route is intact / complete / the train is moving,
// stopped, or parked in a siding.
function brokenRouteHop(t, map) {
  if (!t || !map) return null;
  if (t.in_siding != null) return null; // parked in a siding
  if (t.edge != null) return null;      // moving along an edge
  if (!t.route || t.route.length === 0) return null; // stopped / no route
  const target = t.route[t.route_idx];
  if (target === undefined) return null; // end of route (parked by design)
  const linked = map.edges.some(e =>
    (e.a === t.node && e.b === target) || (e.b === t.node && e.a === target));
  return linked ? null : target;
}

document.getElementById('btn-stop').onclick = () => {
  // Stop the first train: clear its route and park it (free, ADR 0019).
  const t = lastState?.trains[0];
  if (!t) return;
  sfx.click();
  cmd({ type: 'StopTrain', train_id: t.id });
  toast(`Train ${t.id} stopped`);
  setHint(`Train ${t.id} stopped — re-plan its route to restart it`);
};
document.getElementById('btn-loop').onclick = () => {
  const t = lastState?.trains[0];
  if (!t) return toast('Buy a train first (tool 3)', 'bad');
  const route = buildLoopRoute(t.node, world.map, 8);
  if (!route || route.length < 2) {
    return toast('No connected track to loop — build track first', 'bad');
  }
  cmd({ type: 'SetRoute', train_id: t.id, route });
  sfx.build();
  toast(`Loop route set · ${route.length} nodes over ${world.map.edges.length} edges`, 'good');
};
// ---------- loop ----------
connect();
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  composer.setSize(innerWidth, innerHeight);
});

// Enable shadows on world meshes. Done on a throttled sweep so dynamically
// added trains/signals/sidings pick it up too; ground + grid + ghosts opt out.
let shadowSweep = 0;
function applyShadows() {
  scene.traverse(o => {
    if (!o.isMesh) return;
    const m = o.material;
    // Ground/grid (noShadowCast) and unlit UI meshes (ghost previews, node
    // highlight — MeshBasicMaterial) should not cast shadows.
    if (o.userData.noShadowCast || (m && m.isMeshBasicMaterial)) { o.castShadow = false; return; }
    o.castShadow = true;
    o.receiveShadow = true;
  });
}

let lastFrame = performance.now();
renderer.setAnimationLoop(() => {
  const now = performance.now();
  const dt = Math.min(0.05, (now - lastFrame) / 1000);
  lastFrame = now;
  controls.update();
  updateFloatTexts(dt);
  updateTween(dt);
  if ((shadowSweep++ % 20) === 0) applyShadows();
  updateShadowCamera();
  composer.render();
});

// ---------- build & route UI ----------
const ui = {
  mode: 'select',   // select | track | signal | train | route | siding | demolish
  buildFrom: null,  // anchor node id for track/signal/siding ghosts
  ghosts: null,     // THREE.Group of ghost previews
  routeTrain: null, // selected train id (route mode)
  route: [],        // node ids, starting at the train's node
  routeLine: null,  // route preview group
  sidingTrain: null,// selected train id for siding enter/exit (select mode)
};

const raycaster = new THREE.Raycaster();
const pointerNdc = new THREE.Vector2();

const MODE_HINTS = {
  select: 'Pick a tool above, then click the map · Esc cancels',
  track: 'Track: click a node, then a direction — it runs to the first node on that line (20)',
  signal: 'Signal: click a node, then a green neighbour to place a signal (50)',
  siding: 'Siding: click a node, then a direction to lay a passing siding (80)',
  train: 'Train: click any node to buy a train there (200)',
  route: 'Route: click a train, then track nodes; Confirm sends the plan',
  demolish: 'Demolish: click track / a signal / a stopped train to remove it (full refund)',
};

function setHint(text) { document.getElementById('hint').textContent = text; }

function setMode(mode) {
  ui.mode = mode;
  clearGhosts();
  if (mode !== 'route') { ui.routeTrain = null; ui.route = []; clearRoutePreview(); }
  if (mode !== 'select') ui.sidingTrain = null; // build/route modes hide siding ops
  document.querySelectorAll('#hotbar .tool').forEach(b =>
    b.classList.toggle('active', b.dataset.mode === mode));
  document.getElementById('context').classList.toggle('route', mode === 'route');
  document.getElementById('context').classList.toggle('train', false);
  setHint(MODE_HINTS[mode]);
  updateModeStatus();
}

// Fill the "Route to city" target picker from the current map's cities.
// Rebuilt every time the train context opens, so a New game (which swaps
// the map) can never leave a stale option behind.
function populateCitySelect() {
  const sel = document.getElementById('sel-route-city');
  if (!sel) return;
  const cities = lastState?.map?.cities || [];
  sel.innerHTML = cities.map(c => `<option value="${c.id}">${c.name}</option>`).join('');
}

// Show the per-train controls for a train (select mode only): city route,
// loop route, stop, and siding enter/exit. This is how the player manages
// each train in the fleet individually (the "Loop route" / "Stop train"
// menu buttons only target the first train).
function showTrainContext(trainId) {
  ui.sidingTrain = trainId;
  document.getElementById('context').classList.add('train');
  populateCitySelect();
  const t = lastState?.trains?.find(x => x.id === trainId);
  const inSiding = t?.in_siding != null;
  const hop = brokenRouteHop(t, lastState?.map);
  setHint(hop != null
    ? `\u26a0 Train ${trainId} route is broken \u2014 no track to node ${hop}. Rebuild the track (it resumes on its own), re-route it, or Stop it`
    : inSiding
    ? `Train ${trainId} is parked in a siding \u2014 "Return to main line" to send it back`
    : `Train ${trainId} \u2014 Route to city \u00b7 Loop route \u00b7 Stop \u00b7 "Divert to siding" (if a siding is at its node)`);
}

function updateModeStatus() {
  let extra = '';
  if (ui.mode === 'route')
    extra = ui.routeTrain == null
      ? ' — click a train'
      : ` — train ${ui.routeTrain} · ${ui.route.length} node${ui.route.length === 1 ? '' : 's'}`;
  document.getElementById('mode-status').innerHTML = `Mode: <b>${ui.mode}</b>${extra}`;
}

document.querySelectorAll('#hotbar .tool').forEach(b =>
  b.onclick = () => { sfx.click(); setMode(ui.mode === b.dataset.mode ? 'select' : b.dataset.mode); });

const KEY_MODES = { '1': 'track', '2': 'signal', '3': 'train', '4': 'route', '5': 'siding', 'x': 'demolish' };
addEventListener('keydown', ev => {
  if (KEY_MODES[ev.key]) {
    const m = KEY_MODES[ev.key];
    sfx.click();
    setMode(ui.mode === m ? 'select' : m);
  } else if (ev.key === 'Escape') {
    setMode('select');
  } else if (ev.key === ' ') {
    ev.preventDefault();
    // Avoid the keyup also activating a focused button (e.g. a hotbar tool).
    if (document.activeElement?.tagName === 'BUTTON') document.activeElement.blur();
    document.getElementById('btn-pause').click();
  } else if (ev.key === 'r' || ev.key === 'R') {
    document.getElementById('btn-reset').click();
  }
});

// -- hover: node highlight + detail panel --------------------------------
const nodeHighlight = new THREE.Mesh(
  new THREE.TorusGeometry(12, 1, 8, 32),
  new THREE.MeshBasicMaterial({ color: 0x9db8e8, transparent: true, opacity: 0.8 })
);
nodeHighlight.rotation.x = Math.PI / 2;
nodeHighlight.visible = false;
scene.add(nodeHighlight);

const detailEl = document.getElementById('detail');
const detailTitle = document.getElementById('detail-title');
const detailRows = document.getElementById('detail-rows');
function showDetail(title, rows) {
  detailTitle.textContent = title;
  detailRows.innerHTML = rows.map(([k, v]) =>
    `<div class="row"><span>${k}</span><b>${v}</b></div>`).join('');
  detailEl.classList.add('show');
}
function hideDetail() { detailEl.classList.remove('show'); }

renderer.domElement.addEventListener('pointermove', ev => {
  pointerNdc.set((ev.clientX / innerWidth) * 2 - 1, -(ev.clientY / innerHeight) * 2 + 1);
  raycaster.setFromCamera(pointerNdc, camera);
  const targets = [...world.nodeMeshes.values(), ...world.trainMeshes.values(), ...world.cityMeshes.values()];
  let tag = null;
  for (const h of raycaster.intersectObjects(targets, true)) {
    let o = h.object;
    while (o && !o.userData?.tag) o = o.parent;
    if (o) { tag = o.userData.tag; break; }
  }
  if (tag?.kind === 'city') {
    nodeHighlight.visible = false;
    const c = lastState?.map?.cities.find(x => x.id === tag.id);
    if (c) {
      const sup = c.supply.map(([g, q]) => `${g}×${q}`).join(' ') || '—';
      const dem = c.demand.map(([g, q]) => `${g}×${q}`).join(' ') || '—';
      showDetail(`City ${c.name}`, [
        ['Produces (supply)', sup],
        ['Wants (demand)', dem],
      ]);
    }
  } else if (tag?.kind === 'node') {
    const n = nodeById(tag.id);
    if (n) {
      nodeHighlight.visible = true;
      nodeHighlight.position.set(n.pos[0], 3, n.pos[1]);
    }
    const edges = world.map.edges.filter(e => e.a === tag.id || e.b === tag.id).length;
    showDetail(`Node ${tag.id}`, [['Connected edges', edges]]);
  } else if (tag?.kind === 'train') {
    nodeHighlight.visible = false;
    const t = lastState?.trains.find(x => x.id === tag.id);
    if (t) {
      const loaded = t.cargo.reduce((a, [, q]) => a + q, 0);
      const cargo = t.cargo.map(([g, q]) => `${g}×${q}`).join(' ') || '—';
      const rows = [
        ['Position', t.edge != null ? `edge ${t.edge}` : `node ${t.node}`],
        ['Cargo', `${cargo}  (${loaded}/${t.capacity})`],
      ];
      // Broken route: name the unreachable node and the two ways out.
      const hop = brokenRouteHop(t, lastState?.map);
      if (hop != null) {
        rows.push(['Route broken', `no track to node ${hop} — rebuild the track or re-route`]);
      }
      showDetail(`Train ${t.id}`, rows);
    }
  } else {
    nodeHighlight.visible = false;
    hideDetail();
  }
});

// -- ghost previews --------------------------------------------------------
function clearGhosts() {
  if (ui.ghosts) {
    scene.remove(ui.ghosts);
    ui.ghosts.traverse(o => { o.geometry?.dispose(); o.material?.dispose(); });
    ui.ghosts = null;
  }
  ui.buildFrom = null;
}

// Mirrors engine::map::grid_dir_step (ADR 0004 / 0015): 0=E 1=W 2=N 3=S
// 4=NE 5=NW 6=SE 7=SW; diagonals move 300 m per axis.
function gridStep(dir) {
  const m = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,1],[1,-1],[-1,-1]][dir];
  return m ? [m[0] * 300, m[1] * 300] : null;
}

// Mirrors engine::map::first_node_along_ray (ray-connect builder): the
// nearest node within RAY_CORRIDOR perpendicular offset along the ray,
// however far — build previews must match the engine exactly.
const RAY_CORRIDOR = 40;
function firstNodeAlongRay(origin, step) {
  const len = Math.hypot(step[0], step[1]);
  if (!len) return null;
  const ux = step[0] / len, uy = step[1] / len;
  let best = null;
  for (const n of (world.map?.nodes || [])) {
    const rx = n.pos[0] - origin[0], ry = n.pos[1] - origin[1];
    const t = rx * ux + ry * uy;
    if (t <= 1) continue;
    const perp = Math.sqrt(Math.max(0, rx * rx + ry * ry - t * t));
    if (perp > RAY_CORRIDOR) continue;
    if (!best || t < best[1]) best = [n.id, t];
  }
  return best;
}

function nodeById(id) { return world.map?.nodes?.find(n => n.id === id); }

function nearNode(pos, eps = 25) {
  return world.map?.nodes.find(n => Math.hypot(n.pos[0] - pos[0], n.pos[1] - pos[1]) <= eps);
}

function ghostMaterial(ok) {
  return new THREE.MeshBasicMaterial({ color: ok ? 0x44cc66 : 0x885533, transparent: true, opacity: 0.45 });
}

function showTrackGhosts(nodeId) {
  clearGhosts();
  const from = nodeById(nodeId);
  if (!from) return;
  const fp = nodePos(from);
  const g = new THREE.Group();
  for (let d = 0; d < 8; d++) {
    const st = gridStep(d);
    if (!st) continue;
    // Ray-connect preview (mirrors the engine): the ghost runs to the first
    // node along the line — however far — else one grid step out.
    const hit = firstNodeAlongRay([fp.x, fp.z], st);
    const targetNode = hit ? nodeById(hit[0]) : null;
    const tp = targetNode
      ? new THREE.Vector3(targetNode.pos[0], 2, targetNode.pos[1])
      : new THREE.Vector3(fp.x + st[0], 2, fp.z + st[1]);
    const edgeExists = targetNode && world.map.edges.some(
      e => (e.a === nodeId && e.b === targetNode.id) || (e.b === nodeId && e.a === targetNode.id));
    const ok = !edgeExists;
    const grp = new THREE.Group();
    grp.userData.tag = { kind: 'ghost-track', dir: d, ok };
    const bed = new THREE.Mesh(new THREE.CylinderGeometry(4, 4, fp.distanceTo(tp), 10), ghostMaterial(ok));
    bed.position.copy(fp).lerp(tp, 0.5);
    bed.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), tp.clone().sub(fp).normalize());
    const cap = new THREE.Mesh(new THREE.SphereGeometry(8, 12, 8), ghostMaterial(ok));
    cap.position.copy(tp);
    grp.add(bed, cap);
    g.add(grp);
  }
  scene.add(g);
  ui.ghosts = g;
  ui.buildFrom = nodeId;
}

function showSignalGhosts(nodeId) {
  clearGhosts();
  const from = nodeById(nodeId);
  if (!from) return;
  const fp = nodePos(from);
  const g = new THREE.Group();
  for (const e of world.map.edges) {
    if (e.a !== nodeId && e.b !== nodeId) continue;
    const toId = e.a === nodeId ? e.b : e.a;
    const to = nodeById(toId);
    if (!to) continue;
    const tp = nodePos(to);
    // A block-section signal sits ~9 m beside the `from` end, facing `to`.
    const dir3 = tp.clone().sub(fp).normalize();
    const perp = new THREE.Vector3(-dir3.z, 0, dir3.x);
    const already = lastState?.signals?.some(
      s => s.edge === e.id && s.from === nodeId && s.to === toId);
    const grp = new THREE.Group();
    grp.userData.tag = { kind: 'ghost-signal', edge: e.id, ok: !already };
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(3, 12, 8), ghostMaterial(!already));
    lamp.position.copy(fp).add(perp.multiplyScalar(9));
    lamp.position.setY(5);
    grp.add(lamp);
    g.add(grp);
  }
  scene.add(g);
  ui.ghosts = g;
  ui.buildFrom = nodeId;
}

// Siding ghost previews: one per direction, valid only where no edge/siding
// already connects the anchor to the target cell and no siding is placed yet.
function showSidingGhosts(nodeId) {
  clearGhosts();
  const from = nodeById(nodeId);
  if (!from) return;
  const fp = nodePos(from);
  const g = new THREE.Group();
  const alreadySiding = lastState?.sidings?.some(sd => sd.node === nodeId);
  for (let d = 0; d < 8; d++) {
    const st = gridStep(d);
    if (!st) continue;
    // Ray-connect preview (mirrors the engine), same rule as track ghosts.
    const hit = firstNodeAlongRay([fp.x, fp.z], st);
    const targetNode = hit ? nodeById(hit[0]) : null;
    const tp = targetNode
      ? new THREE.Vector3(targetNode.pos[0], 2, targetNode.pos[1])
      : new THREE.Vector3(fp.x + st[0], 2, fp.z + st[1]);
    const edgeExists = targetNode && world.map.edges.some(
      e => (e.a === nodeId && e.b === targetNode.id) || (e.b === nodeId && e.a === targetNode.id));
    const ok = !edgeExists && !alreadySiding;
    const grp = new THREE.Group();
    grp.userData.tag = { kind: 'ghost-siding', dir: d, ok };
    // A short spur (lighter than the main track bed) + an end marker.
    const bed = new THREE.Mesh(new THREE.CylinderGeometry(3, 3, fp.distanceTo(tp), 10), ghostMaterial(ok));
    bed.position.copy(fp).lerp(tp, 0.5);
    bed.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), tp.clone().sub(fp).normalize());
    const cap = new THREE.Mesh(new THREE.SphereGeometry(6, 12, 8), ghostMaterial(ok));
    cap.position.copy(tp);
    grp.add(bed, cap);
    g.add(grp);
  }
  scene.add(g);
  ui.ghosts = g;
  ui.buildFrom = nodeId;
}

// -- picking ---------------------------------------------------------------
let downXY = null;
renderer.domElement.addEventListener('pointerdown', ev => { downXY = [ev.clientX, ev.clientY]; });
renderer.domElement.addEventListener('pointerup', ev => {
  if (ev.button !== 0 || !downXY) return;
  const moved = Math.hypot(ev.clientX - downXY[0], ev.clientY - downXY[1]);
  downXY = null;
  if (moved > 6) return; // camera drag, not a click
  handleClick(pick(ev));
});

function pick(ev) {
  pointerNdc.set((ev.clientX / innerWidth) * 2 - 1, -(ev.clientY / innerHeight) * 2 + 1);
  raycaster.setFromCamera(pointerNdc, camera);
  // Edges and signals are only pickable in demolish mode; in build modes they
  // stay transparent to picking so a ray that crosses a track still reaches the
  // node behind it (the pre-existing track/signal build behaviour).
  const targets = [...world.nodeMeshes.values(), ...world.trainMeshes.values()];
  if (ui.mode === 'demolish') {
    targets.push(...world.edgeMeshes.values(), ...world.signalMeshes.values());
  }
  if (ui.ghosts) targets.push(ui.ghosts);
  for (const h of raycaster.intersectObjects(targets, true)) {
    let o = h.object;
    while (o && !o.userData?.tag) o = o.parent;
    if (o) return o.userData.tag;
  }
  return null;
}

function handleClick(tag) {
  if (!tag) {
    if (ui.mode === 'track' || ui.mode === 'signal' || ui.mode === 'siding') clearGhosts();
    return;
  }
  switch (tag.kind) {
    case 'node': return onNodeClick(tag.id);
    case 'train': return onTrainClick(tag.id);
    case 'edge':
      if (ui.mode !== 'demolish') return;
      cmd({ type: 'DeleteTrack', edge: tag.id });
      sfx.build();
      toast(`+${COSTS.track} funds · track removed`);
      setHint(`Removed track ${tag.id} (+${COSTS.track})`);
      return;
    case 'signal':
      if (ui.mode !== 'demolish') return;
      cmd({ type: 'DeleteSignal', signal: tag.id });
      sfx.build();
      toast(`+${COSTS.signal} funds · signal removed`);
      setHint(`Removed signal ${tag.id} (+${COSTS.signal})`);
      return;
    case 'ghost-track':
      if (!tag.ok) return;
      cmd({ type: 'BuildTrack', from: ui.buildFrom, dir: tag.dir });
      clearGhosts();
      sfx.build();
      toast(`−${COSTS.track} funds · track built`);
      setHint('Built a 300 m track segment (−20)');
      return;
    case 'ghost-signal':
      if (!tag.ok) return;
      cmd({ type: 'BuildSignal', edge: tag.edge, from: ui.buildFrom });
      clearGhosts();
      sfx.build();
      toast(`−${COSTS.signal} funds · signal placed`);
      setHint('Placed a block-section signal (−50)');
      return;
    case 'ghost-siding':
      if (!tag.ok) return;
      cmd({ type: 'BuildSiding', node: ui.buildFrom, dir: tag.dir });
      clearGhosts();
      sfx.build();
      toast(`−${COSTS.siding} funds · siding built`);
      setHint('Built a passing siding (−80)');
      return;
  }
}

function onNodeClick(nodeId) {
  if (ui.mode === 'track') {
    if (ui.buildFrom === nodeId) return clearGhosts();
    showTrackGhosts(nodeId);
    setHint(`Anchor node ${nodeId} — click a green direction (Esc cancels)`);
  } else if (ui.mode === 'signal') {
    showSignalGhosts(nodeId);
    setHint(`Anchor node ${nodeId} — click a green neighbour (Esc cancels)`);
  } else if (ui.mode === 'siding') {
    if (ui.buildFrom === nodeId) return clearGhosts();
    showSidingGhosts(nodeId);
    setHint(`Anchor node ${nodeId} — click a green direction to lay a siding (Esc cancels)`);
  } else if (ui.mode === 'train') {
    cmd({ type: 'BuyTrain', node: nodeId });
    sfx.build();
    setHint(`Sent: buy train at node ${nodeId} (200)`);
  } else if (ui.mode === 'route') {
    if (ui.routeTrain == null) return setHint('Click a train first to start the route');
    if (ui.route[ui.route.length - 1] !== nodeId) {
      ui.route.push(nodeId);
      updateModeStatus();
      rebuildRoutePreview();
    }
  }
}

function onTrainClick(trainId) {
  if (ui.mode === 'demolish') {
    const t = lastState?.trains?.find(x => x.id === trainId);
    if (!t) return;
    if (t.edge != null) {
      toast('Train is moving — stop it before demolishing', 'bad');
      return;
    }
    cmd({ type: 'DeleteTrain', train: trainId });
    sfx.build();
    toast(`+${COSTS.train} funds · train removed`);
    setHint(`Removed train ${trainId} (+${COSTS.train})`);
    return;
  }
  if (ui.mode === 'route') {
    const t = lastState?.trains?.find(x => x.id === trainId);
    if (!t) return;
    ui.routeTrain = trainId;
    ui.route = [t.node];
    updateModeStatus();
    rebuildRoutePreview();
    setHint(`Train ${trainId} selected — click track nodes, then Confirm`);
    return;
  }
  if (ui.mode === 'select') {
    // Select mode: show the per-train controls (loop / stop / siding) for
    // this train.
    showTrainContext(trainId);
  }
}

// -- route preview ---------------------------------------------------------
function clearRoutePreview() {
  if (ui.routeLine) {
    scene.remove(ui.routeLine);
    ui.routeLine.traverse(o => { o.geometry?.dispose(); o.material?.dispose(); });
    ui.routeLine = null;
  }
}

function rebuildRoutePreview() {
  clearRoutePreview();
  if (ui.route.length < 2) return;
  const g = new THREE.Group();
  for (let i = 0; i + 1 < ui.route.length; i++) {
    const a = nodeById(ui.route[i]), b = nodeById(ui.route[i + 1]);
    if (!a || !b) continue;
    const pa = nodePos(a), pb = nodePos(b);
    const linked = world.map.edges.some(
      e => (e.a === a.id && e.b === b.id) || (e.b === a.id && e.a === b.id));
    g.add(new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([pa.clone().setY(9), pb.clone().setY(9)]),
      new THREE.LineBasicMaterial({ color: linked ? 0x44ff88 : 0xff5544 })));
  }
  scene.add(g);
  ui.routeLine = g;
}

document.getElementById('btn-route-confirm').onclick = () => {
  const t = lastState?.trains?.find(x => x.id === ui.routeTrain);
  if (!t) return;
  // The train may have moved since we started; the engine requires the route
  // to start at its current node, so re-anchor it.
  const route = [t.node];
  for (const n of ui.route) if (n !== route[route.length - 1]) route.push(n);
  if (route.length < 2) return setHint('Route needs at least one hop');
  sfx.click();
  cmd({ type: 'SetRoute', train_id: ui.routeTrain, route });
  setMode('select');
  setHint(`Sent route for train ${t.id} (${route.length} nodes)`);
};

document.getElementById('btn-route-clear').onclick = () => {
  ui.routeTrain = null;
  ui.route = [];
  clearRoutePreview();
  updateModeStatus();
};

// Per-train controls (shown when a train is selected in select mode).
// These let the player manage *any* train in the fleet, not just the first
// (the "Loop route" / "Stop train" menu buttons target trains[0]).
document.getElementById('btn-train-loop').onclick = () => {
  const t = lastState?.trains?.find(x => x.id === ui.sidingTrain);
  if (!t) return;
  if (t.in_siding != null) {
    return toast(`Train ${t.id} is parked in a siding — return it to the main line first`, 'bad');
  }
  const route = buildLoopRoute(t.node, world.map, 8);
  if (!route || route.length < 2) {
    return toast('No connected track to loop — build track first', 'bad');
  }
  cmd({ type: 'SetRoute', train_id: t.id, route });
  sfx.build();
  toast(`Loop route set for train ${t.id} · ${route.length} nodes`, 'good');
};
// City route planner: send the selected train on a multi-lap out-and-back
// shuttle to the chosen city (shortest hop path over the current track).
document.getElementById('btn-train-city').onclick = () => {
  const t = lastState?.trains?.find(x => x.id === ui.sidingTrain);
  if (!t) return;
  if (t.in_siding != null) {
    return toast(`Train ${t.id} is parked in a siding — return it to the main line first`, 'bad');
  }
  const sel = document.getElementById('sel-route-city');
  const city = lastState?.map?.cities?.find(c => String(c.id) === sel.value);
  if (!city) return toast('Pick a city first', 'bad');
  if (t.node === city.station) {
    return toast(`Train ${t.id} is already at ${city.name} — pick another city, or use Loop route`, 'bad');
  }
  const route = buildCityRoute(t.node, city.station, world.map, 8);
  if (!route || route.length < 2) {
    return toast(`No track from here to ${city.name} — build track first`, 'bad');
  }
  cmd({ type: 'SetRoute', train_id: t.id, route });
  sfx.build();
  toast(`City route set for train ${t.id} → ${city.name} · 8 round trips · ${route.length} nodes`, 'good');
};
document.getElementById('btn-train-stop').onclick = () => {
  const t = lastState?.trains?.find(x => x.id === ui.sidingTrain);
  if (!t) return;
  sfx.click();
  cmd({ type: 'StopTrain', train_id: t.id });
  toast(`Train ${t.id} stopped`);
  setHint(`Train ${t.id} stopped — re-plan its route to restart it`);
};

// Siding enter/exit controls (shown when a train is selected in select mode).
document.getElementById('btn-siding-enter').onclick = () => {
  const t = lastState?.trains?.find(x => x.id === ui.sidingTrain);
  if (!t) return;
  sfx.click();
  cmd({ type: 'EnterSiding', train_id: t.id, node: t.node });
  toast(`Sent: divert train ${t.id} to the siding at node ${t.node}`);
};
document.getElementById('btn-siding-exit').onclick = () => {
  const t = lastState?.trains?.find(x => x.id === ui.sidingTrain);
  if (!t) return;
  const node = t.in_siding ?? t.node;
  sfx.click();
  cmd({ type: 'ExitSiding', train_id: t.id, node });
  toast(`Sent: train ${t.id} back to the main line at node ${node}`);
};

// ---------- test hook ----------
window.__ts = {
  nodeScreen(id, y = 3) {
    const n = nodeById(id);
    const v = new THREE.Vector3(n.pos[0], y, n.pos[1]).project(camera);
    return { x: (v.x + 1) / 2 * innerWidth, y: (-v.y + 1) / 2 * innerHeight };
  },
  ghostScreen(fromId, d) {
    const f = nodeById(fromId);
    const st = gridStep(d);
    const v = new THREE.Vector3(f.pos[0] + st[0], 3, f.pos[1] + st[1]).project(camera);
    return { x: (v.x + 1) / 2 * innerWidth, y: (-v.y + 1) / 2 * innerHeight };
  },
  trainScreen(id, y = 6) {
    const m = world.trainMeshes.get(id);
    if (!m) return null;
    const v = m.position.clone().project(camera);
    return { x: (v.x + 1) / 2 * innerWidth, y: (-v.y + 1) / 2 * innerHeight };
  },
  state: () => lastState,
  mode: () => ui.mode,
  ghostDirs() {
    if (!ui.ghosts) return [];
    return ui.ghosts.children.map(c => c.userData.tag)
      .filter(t => t?.kind === 'ghost-track').map(t => ({ dir: t.dir, ok: t.ok }));
  },
  cities: () => lastState?.map?.cities?.map(c => ({ id: c.id, name: c.name, station: c.station })) ?? [],
  floats: () => floatTexts.length,
  deliveries: () => deliveryCount,
  paused: () => paused,
  buildLoopRoute,
  buildCityRoute,
  brokenRouteHop,
  brokenSet: () => [...(lastBroken || new Map()).entries()],
  // --- visuals debug (phase 1) ---
  _scene: scene, _sky: sky, _renderer: renderer, _camera: camera,
  _dir: dir, _hemi: hemi, _ground: ground, _composer: composer, _bloom: bloom,
  _controls: controls,
  _env: () => scene.environment ? 'set' : 'null',
  _skyInScene: () => scene.children.includes(sky),
  _directRender: () => renderer.render(scene, camera),
  _shadowMap: () => (dir.shadow.map ? dir.shadow.map.width + 'px' : 'NULL'),
  _lookAt: (x, y, z) => { controls.target.set(x, y, z); camera.position.set(x + 200, 150, z + 260); controls.update(); },
  _applyShadows: () => applyShadows(),
  _renderComposer: (n = 1) => { applyShadows(); updateShadowCamera(); for (let i = 0; i < n; i++) composer.render(); },
  _renderDirect: (n = 1) => { applyShadows(); updateShadowCamera(); for (let i = 0; i < n; i++) renderer.render(scene, camera); },
};

