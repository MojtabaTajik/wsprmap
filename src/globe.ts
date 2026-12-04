import Globe, { type GlobeInstance } from 'globe.gl';
import * as THREE from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { bandInfo, hexToRgb } from './bands';
import { arcPoints, circlePoints, fromCartesian, GLOBE_RADIUS, subsolarPoint, toCartesian } from './geo';
import { makeEarthMaterial, makeEarthTexture } from './earth';
import type { Spot } from './api';

// Point sprites are sized by perspective, so they would grow without bound when the camera is close.
// The perspective factor (device px per aSize unit) is capped by uMaxScale, so size order is kept.
const STATION_MAX_SCALE = 3; // stations and pings: at most 3 CSS px per aSize unit (2.2 to 5.4 gives 7 to 16 px)
const MARK_MAX_SCALE = 2; // balloon fix dots (aSize 2.5, 5 px) and head (aSize 8, 16 px)
const TRACK_LINE_PX = 3;
const SEG = 40; // segments per arc
const V = SEG + 1;
const DIM = 0.07;

export interface Station {
  call: string;
  loc: string;
  lat: number;
  lon: number;
  tx: number;
  rx: number;
  bands: Map<number, number>;
  best: Spot | null; // longest path involving this station
  unit: THREE.Vector3;
  visible: boolean;
}

export type Hover = { kind: 'station'; station: Station } | { kind: 'arc'; index: number } | null;

export interface GlobeHooks {
  onHover(h: Hover, x: number, y: number): void;
  onSelect(call: string | null): void;
  onArc(index: number): void;
  onRotateStop?(): void;
}

const arcVert = /* glsl */ `
attribute float aT;
attribute vec3 aColor;
attribute float aBirth;
attribute float aAlpha;
attribute float aPhase;
attribute float aArc;
attribute float aState;
varying float vT; varying vec3 vColor; varying float vBirth; varying float vAlpha;
varying float vPhase; varying float vArc; varying float vState;
void main() {
  vT = aT; vColor = aColor; vBirth = aBirth; vAlpha = aAlpha; vPhase = aPhase; vArc = aArc; vState = aState;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const arcFrag = /* glsl */ `
uniform float uTime;
uniform float uHover;
uniform float uMotion;
varying float vT; varying vec3 vColor; varying float vBirth; varying float vAlpha;
varying float vPhase; varying float vArc; varying float vState;
void main() {
  if (vState < 0.001) discard;
  float age = uTime - vBirth;
  if (age < 0.0) discard;
  float draw = clamp(age / 1.8, 0.0, 1.0);
  float p = 1.0 - pow(1.0 - draw, 3.0);
  if (vT > p) discard;
  float head = exp(-(p - vT) * 16.0) * (1.0 - draw) * 2.0;
  float cyc = fract(uTime * 0.11 * uMotion + vPhase);
  float pulse = exp(-pow((vT - cyc) * 9.0, 2.0));
  float a = vAlpha * (0.30 + 0.9 * pulse * uMotion + head);
  vec3 col = vColor * (1.0 + 0.6 * pulse * uMotion + head);
  if (abs(vArc - uHover) < 0.5) { a = 1.0; col = mix(col, vec3(1.0), 0.55); }
  a *= vState;
  gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
}`;

const pointVert = /* glsl */ `
uniform float uScale;
uniform float uMaxScale;
attribute vec3 aColor;
attribute float aSize;
attribute float aState;
varying vec3 vColor; varying float vState;
void main() {
  vColor = aColor; vState = aState;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = aSize * min(uScale / -mv.z, uMaxScale) * step(0.001, aState);
  gl_Position = projectionMatrix * mv;
}`;

const pointFrag = /* glsl */ `
varying vec3 vColor; varying float vState;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  if (d > 1.0 || vState < 0.001) discard;
  float core = smoothstep(0.55, 0.25, d);
  float halo = smoothstep(1.0, 0.0, d) * 0.35;
  float a = (core + halo) * vState;
  gl_FragColor = vec4(mix(vColor, vec3(1.0), core * 0.55), a);
}`;

const pingVert = /* glsl */ `
uniform float uScale;
uniform float uMaxScale;
uniform float uTime;
attribute vec3 aColor;
attribute float aBirth;
attribute float aState;
varying vec3 vColor; varying float vK;
void main() {
  vColor = aColor;
  float k = (uTime - aBirth - 1.7) / 1.6;
  vK = k;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float on = step(0.0, k) * step(k, 1.0) * step(0.5, aState);
  gl_PointSize = (3.0 + 11.0 * k) * 0.9 * min(uScale / -mv.z, uMaxScale) * on;
  gl_Position = projectionMatrix * mv;
}`;

const pingFrag = /* glsl */ `
varying vec3 vColor; varying float vK;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  if (d > 1.0) discard;
  float ring = smoothstep(0.78, 0.92, d) * smoothstep(1.0, 0.94, d);
  gl_FragColor = vec4(vColor, ring * (1.0 - vK) * 0.9);
}`;

/** sRGB triples to linear triples (LineMaterial converts linear to sRGB on output; the point shader does not). */
function toLinear(rgb: number[]): number[] {
  const c = new THREE.Color();
  const out: number[] = [];
  for (let i = 0; i < rgb.length; i += 3) {
    c.setRGB(rgb[i], rgb[i + 1], rgb[i + 2], THREE.SRGBColorSpace);
    out.push(c.r, c.g, c.b);
  }
  return out;
}

export class WsprGlobe {
  readonly globe: GlobeInstance;
  private readonly el: HTMLElement;
  private readonly t0 = performance.now();
  private readonly arcMat: THREE.ShaderMaterial;
  private readonly stationMat: THREE.ShaderMaterial;
  private readonly pingMat: THREE.ShaderMaterial;
  private readonly markMat: THREE.ShaderMaterial; // balloon head and fix dots
  private earthMat?: THREE.ShaderMaterial;
  private arcMesh: THREE.LineSegments | null = null;
  private stationPts: THREE.Points | null = null;
  private pingPts: THREE.Points | null = null;
  private rings: THREE.Group | null = null;
  private track: THREE.Group | null = null;

  private spots: Spot[] = [];
  private stations = new Map<string, Station>();
  private mids: THREE.Vector3[] = [];
  private births = new Map<number, number>();
  private isShown: (band: number) => boolean = () => true;
  private selected: string | null = null;
  /** The user asked the OS for less motion: no auto-rotate, no draw-in animation, no travelling pulses. */
  private readonly reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  private rotateWanted = !this.reduced;
  private resumeTimer = 0;
  private pickQueued = false;
  private pointer = { x: 0, y: 0, inside: false };
  private down = { x: 0, y: 0 };
  private lastHover: Hover = null;
  private surfacePick: ((lat: number, lon: number) => void) | null = null;

  constructor(
    container: HTMLElement,
    private hooks: GlobeHooks,
  ) {
    this.el = container;
    const placeholder = new THREE.MeshBasicMaterial({ color: 0x0b1224 });
    this.globe = new Globe(container, { animateIn: false, rendererConfig: { antialias: true, alpha: true } })
      .backgroundColor('rgba(0,0,0,0)')
      .globeMaterial(placeholder)
      .showAtmosphere(true)
      .atmosphereColor('#4f7cff')
      .atmosphereAltitude(0.16)
      .pointOfView({ lat: 28, lng: -25, altitude: 2.6 });

    const renderer = this.globe.renderer();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    const camera = this.globe.camera() as THREE.PerspectiveCamera;
    camera.far = 5000;
    camera.updateProjectionMatrix();

    const controls = this.globe.controls() as import('three/examples/jsm/controls/OrbitControls.js').OrbitControls;
    controls.autoRotate = !this.reduced;
    controls.autoRotateSpeed = 0.35;
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 125;
    controls.maxDistance = 520;
    controls.zoomSpeed = 0.7;
    controls.rotateSpeed = 0.6;
    // Rotation runs only until the first touch or drag. After that it stays still unless turned back on.
    controls.addEventListener('start', () => {
      this.pauseRotate();
      if (this.rotateWanted) {
        this.rotateWanted = false;
        this.hooks.onRotateStop?.();
      }
    });
    controls.addEventListener('end', () => this.scheduleResume());

    const dpr = () => renderer.getPixelRatio();
    const scale = () => (renderer.domElement.clientHeight * renderer.getPixelRatio()) / 2 / Math.tan((camera.fov * Math.PI) / 360);
    const common = { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending } as const;
    this.arcMat = new THREE.ShaderMaterial({
      ...common,
      uniforms: { uTime: { value: 0 }, uHover: { value: -1 }, uMotion: { value: this.reduced ? 0 : 1 } },
      vertexShader: arcVert,
      fragmentShader: arcFrag,
    });
    this.stationMat = new THREE.ShaderMaterial({
      ...common,
      blending: THREE.NormalBlending,
      uniforms: { uScale: { value: scale() }, uMaxScale: { value: STATION_MAX_SCALE * dpr() } },
      vertexShader: pointVert,
      fragmentShader: pointFrag,
    });
    this.markMat = new THREE.ShaderMaterial({
      ...common,
      blending: THREE.NormalBlending,
      uniforms: { uScale: { value: scale() }, uMaxScale: { value: MARK_MAX_SCALE * dpr() } },
      vertexShader: pointVert,
      fragmentShader: pointFrag,
    });
    this.pingMat = new THREE.ShaderMaterial({
      ...common,
      uniforms: { uScale: { value: scale() }, uTime: { value: 0 }, uMaxScale: { value: STATION_MAX_SCALE * dpr() } },
      vertexShader: pingVert,
      fragmentShader: pingFrag,
    });

    const fit = () => this.globe.width(container.clientWidth).height(container.clientHeight);
    fit();
    window.addEventListener('resize', fit);

    this.addStars();
    this.updateSun();
    setInterval(() => this.updateSun(), 30000);

    const tick = () => {
      const t = this.now();
      this.arcMat.uniforms.uTime.value = t;
      this.pingMat.uniforms.uTime.value = t;
      const s = scale();
      this.stationMat.uniforms.uScale.value = s;
      this.pingMat.uniforms.uScale.value = s;
      this.markMat.uniforms.uScale.value = s;
      const d = dpr();
      this.stationMat.uniforms.uMaxScale.value = STATION_MAX_SCALE * d;
      this.markMat.uniforms.uMaxScale.value = MARK_MAX_SCALE * d;
      this.pingMat.uniforms.uMaxScale.value = STATION_MAX_SCALE * d;
      requestAnimationFrame(tick);
    };
    tick();

    makeEarthTexture().then((tex) => {
      tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
      this.earthMat = makeEarthMaterial(tex);
      this.globe.globeMaterial(this.earthMat);
      this.updateSun();
    });

    const dom = renderer.domElement;
    dom.addEventListener('pointermove', (e) => {
      const r = dom.getBoundingClientRect();
      this.pointer = { x: e.clientX - r.left, y: e.clientY - r.top, inside: true };
      this.queuePick();
    });
    dom.addEventListener('pointerleave', () => {
      this.pointer.inside = false;
      this.setHover(null);
    });
    dom.addEventListener('pointerdown', (e) => (this.down = { x: e.clientX, y: e.clientY }));
    dom.addEventListener('pointerup', (e) => {
      if (Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y) > 5) return;
      if (this.surfacePick) {
        const p = this.surfacePoint(e.clientX, e.clientY);
        if (p) this.surfacePick(p.lat, p.lon);
        return;
      }
      const h = this.pick();
      if (h?.kind === 'station') this.hooks.onSelect(h.station.call);
      else if (h?.kind === 'arc') this.hooks.onArc(h.index);
      else this.hooks.onSelect(null);
    });
  }

  private now() {
    return (performance.now() - this.t0) / 1000;
  }

  private addStars() {
    const n = 1800;
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const u = Math.random() * 2 - 1;
      const a = Math.random() * Math.PI * 2;
      const s = Math.sqrt(1 - u * u);
      const r = 1500 + Math.random() * 500;
      pos.set([r * s * Math.cos(a), r * u, r * s * Math.sin(a)], i * 3);
      const b = 0.25 + Math.random() ** 3 * 0.75;
      col.set([b * 0.8, b * 0.88, b], i * 3);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const m = new THREE.PointsMaterial({ size: 1.6, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.8, depthWrite: false });
    this.globe.scene().add(new THREE.Points(g, m));
  }

  updateSun() {
    if (!this.earthMat) return;
    const { lat, lon } = subsolarPoint(new Date());
    const [x, y, z] = toCartesian(lat, lon, 1);
    this.earthMat.uniforms.uSun.value.set(x, y, z);
  }

  setNightShading(on: boolean) {
    if (this.earthMat) this.earthMat.uniforms.uNight.value = on ? 1 : 0;
  }

  // ---- Data ----

  /** Replace the drawn spots. Spots already on the globe keep their place; new ones animate in. */
  setSpots(spots: Spot[], mode: 'stagger' | 'new') {
    const t = this.now();
    const next = new Map<number, number>();
    for (const s of spots) {
      const prev = mode === 'new' ? this.births.get(s.id) : undefined;
      if (prev !== undefined) next.set(s.id, prev);
      else next.set(s.id, this.reduced ? -100 : mode === 'stagger' ? t + Math.random() * 1.6 : t + Math.random() * 3);
    }
    // First fill of an empty globe should read as "everything arrives", not "everything is old".
    this.births = next;
    this.spots = spots;
    this.rebuild();
    // Arc indices changed: drop the old highlight and re-pick under the cursor.
    this.arcMat.uniforms.uHover.value = -1;
    this.lastHover = null;
    this.hooks.onHover(null, 0, 0);
    if (this.pointer.inside) this.queuePick();
  }

  private rebuild() {
    const scene = this.globe.scene();
    for (const o of [this.arcMesh, this.stationPts, this.pingPts]) {
      if (!o) continue;
      scene.remove(o);
      o.geometry.dispose();
    }
    const A = this.spots.length;
    const pos = new Float32Array(A * V * 3);
    const aT = new Float32Array(A * V);
    const aColor = new Float32Array(A * V * 3);
    const aBirth = new Float32Array(A * V);
    const aAlpha = new Float32Array(A * V);
    const aPhase = new Float32Array(A * V);
    const aArc = new Float32Array(A * V);
    const aState = new Float32Array(A * V);
    const index = new Uint32Array(A * SEG * 2);
    this.mids = [];
    this.stations = new Map();

    const pingPos = new Float32Array(A * 3);
    const pingCol = new Float32Array(A * 3);
    const pingBirth = new Float32Array(A);

    this.spots.forEach((s, i) => {
      const peak = 0.03 + 0.2 * Math.min(1, s.dist / 16000);
      const pts = arcPoints(s.txLat, s.txLon, s.rxLat, s.rxLon, SEG, peak);
      pos.set(pts, i * V * 3);
      const [r, g, b] = hexToRgb(bandInfo(s.band).color);
      const alpha = 0.3 + 0.7 * Math.min(1, Math.max(0, (s.snr + 28) / 32));
      const birth = this.births.get(s.id) ?? 0;
      const phase = (s.id * 0.6180339) % 1;
      for (let k = 0; k < V; k++) {
        const v = i * V + k;
        aT[v] = k / SEG;
        aColor.set([r, g, b], v * 3);
        aBirth[v] = birth;
        aAlpha[v] = alpha;
        aPhase[v] = phase;
        aArc[v] = i;
      }
      for (let k = 0; k < SEG; k++) index.set([i * V + k, i * V + k + 1], (i * SEG + k) * 2);
      const m = SEG >> 1;
      this.mids.push(new THREE.Vector3(pts[m * 3], pts[m * 3 + 1], pts[m * 3 + 2]));
      pingPos.set(toCartesian(s.rxLat, s.rxLon, GLOBE_RADIUS * 1.004), i * 3);
      pingCol.set([r, g, b], i * 3);
      pingBirth[i] = birth;
      this.touch(s.tx, s.txLoc, s.txLat, s.txLon, 'tx', s);
      this.touch(s.rx, s.rxLoc, s.rxLat, s.rxLon, 'rx', s);
    });

    const ag = new THREE.BufferGeometry();
    ag.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    ag.setAttribute('aT', new THREE.BufferAttribute(aT, 1));
    ag.setAttribute('aColor', new THREE.BufferAttribute(aColor, 3));
    ag.setAttribute('aBirth', new THREE.BufferAttribute(aBirth, 1));
    ag.setAttribute('aAlpha', new THREE.BufferAttribute(aAlpha, 1));
    ag.setAttribute('aPhase', new THREE.BufferAttribute(aPhase, 1));
    ag.setAttribute('aArc', new THREE.BufferAttribute(aArc, 1));
    ag.setAttribute('aState', new THREE.BufferAttribute(aState, 1));
    ag.setIndex(new THREE.BufferAttribute(index, 1));
    this.arcMesh = new THREE.LineSegments(ag, this.arcMat);
    this.arcMesh.frustumCulled = false;
    this.arcMesh.renderOrder = 2;

    const pg = new THREE.BufferGeometry();
    pg.setAttribute('position', new THREE.BufferAttribute(pingPos, 3));
    pg.setAttribute('aColor', new THREE.BufferAttribute(pingCol, 3));
    pg.setAttribute('aBirth', new THREE.BufferAttribute(pingBirth, 1));
    pg.setAttribute('aState', new THREE.BufferAttribute(new Float32Array(A), 1));
    this.pingPts = new THREE.Points(pg, this.pingMat);
    this.pingPts.frustumCulled = false;
    this.pingPts.renderOrder = 3;

    const list = [...this.stations.values()];
    const sp = new Float32Array(list.length * 3);
    const sc = new Float32Array(list.length * 3);
    const ss = new Float32Array(list.length);
    list.forEach((st, i) => {
      sp.set(toCartesian(st.lat, st.lon, GLOBE_RADIUS * 1.003), i * 3);
      let top = -1;
      let topBand = 0;
      for (const [b, n] of st.bands) if (n > top) ((top = n), (topBand = b));
      sc.set(hexToRgb(bandInfo(topBand).color), i * 3);
      ss[i] = 2.2 + Math.min(3.2, Math.sqrt(st.tx + st.rx) * 0.55);
    });
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
    sg.setAttribute('aColor', new THREE.BufferAttribute(sc, 3));
    sg.setAttribute('aSize', new THREE.BufferAttribute(ss, 1));
    sg.setAttribute('aState', new THREE.BufferAttribute(new Float32Array(list.length), 1));
    this.stationPts = new THREE.Points(sg, this.stationMat);
    this.stationPts.frustumCulled = false;
    this.stationPts.renderOrder = 4;

    scene.add(this.arcMesh, this.pingPts, this.stationPts);
    this.applyStates();
  }

  private touch(call: string, loc: string, lat: number, lon: number, role: 'tx' | 'rx', s: Spot) {
    let st = this.stations.get(call);
    if (!st) {
      const [x, y, z] = toCartesian(lat, lon, 1);
      st = { call, loc, lat, lon, tx: 0, rx: 0, bands: new Map(), best: null, unit: new THREE.Vector3(x, y, z), visible: true };
      this.stations.set(call, st);
    }
    st[role]++;
    st.bands.set(s.band, (st.bands.get(s.band) ?? 0) + 1);
    if (!st.best || s.dist > st.best.dist) st.best = s;
  }

  getStations(): Station[] {
    return [...this.stations.values()];
  }

  getStation(call: string): Station | undefined {
    return this.stations.get(call);
  }

  // ---- Filtering / selection ----

  setBandFilter(isShown: (band: number) => boolean) {
    this.isShown = isShown;
    this.applyStates();
  }

  setSelected(call: string | null) {
    this.selected = call;
    this.applyStates();
  }

  setHoverArc(index: number | null) {
    this.arcMat.uniforms.uHover.value = index ?? -1;
  }

  /** Recompute per-vertex visibility: band filter first, then dim everything outside the selection. */
  private applyStates() {
    if (!this.arcMesh || !this.stationPts || !this.pingPts) return;
    const st = this.arcMesh.geometry.getAttribute('aState') as THREE.BufferAttribute;
    const ping = this.pingPts.geometry.getAttribute('aState') as THREE.BufferAttribute;
    const touched = new Map<string, boolean>(); // station -> has a visible arc, and is it in focus
    const sel = this.selected;
    // Many highlighted arcs add up to white, so ease the boost off when a station has a lot of them.
    const involved = sel ? this.spots.reduce((n, s) => n + (s.tx === sel || s.rx === sel ? 1 : 0), 0) : 0;
    const boost = involved > 300 ? 0.75 : involved > 80 ? 1 : 1.8;
    this.spots.forEach((s, i) => {
      let v = 1;
      if (!this.isShown(s.band)) v = 0;
      else if (sel) v = s.tx === sel || s.rx === sel ? boost : DIM;
      st.array.fill(v, i * V, (i + 1) * V);
      ping.array[i] = v;
      if (v > 0) {
        const focus = v !== DIM;
        if (focus || !touched.has(s.tx)) touched.set(s.tx, focus || (touched.get(s.tx) ?? false));
        if (focus || !touched.has(s.rx)) touched.set(s.rx, focus || (touched.get(s.rx) ?? false));
      }
    });
    st.needsUpdate = true;
    ping.needsUpdate = true;

    const ps = this.stationPts.geometry.getAttribute('aState') as THREE.BufferAttribute;
    let i = 0;
    for (const station of this.stations.values()) {
      const t = touched.get(station.call);
      station.visible = t !== undefined;
      ps.array[i++] = t === undefined ? 0 : sel ? (t ? 1 : 0.05) : 0.85;
    }
    ps.needsUpdate = true;
  }

  /** Distance rings around a station (My station mode). Pass null to clear. */
  setRings(center: { lat: number; lon: number } | null, radiiKm: number[]) {
    const scene = this.globe.scene();
    if (this.rings) {
      scene.remove(this.rings);
      this.rings.children.forEach((c) => {
        (c as THREE.LineLoop).geometry.dispose();
        ((c as THREE.LineLoop).material as THREE.Material).dispose();
      });
      this.rings = null;
    }
    if (!center) return;
    const group = new THREE.Group();
    radiiKm.forEach((km, i) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(circlePoints(center.lat, center.lon, km), 3));
      const m = new THREE.LineBasicMaterial({ color: 0x8fb0ff, transparent: true, opacity: 0.16 + 0.05 * (i % 2), depthWrite: false });
      group.add(new THREE.LineLoop(g, m));
    });
    this.rings = group;
    scene.add(group);
  }

  /**
   * Balloon track: a polyline whose height follows altitude (exaggerated about 40x so it is visible),
   * colored from blue (low) to gold (high), with faint drop lines to the ground and a bright head marker.
   * Segments across gaps longer than `gapSec` are left open (balloons often stop transmitting at night).
   */
  setTrack(points: { lat: number; lon: number; alt: number; t: number }[] | null, gapSec = 3 * 3600) {
    const scene = this.globe.scene();
    if (this.track) {
      scene.remove(this.track);
      this.track.children.forEach((c) => {
        const o = c as THREE.Mesh;
        o.geometry.dispose();
        if (o.material !== this.markMat) (o.material as THREE.Material).dispose();
      });
      this.track = null;
    }
    if (!points || !points.length) return;
    const pos = (p: { lat: number; lon: number; alt: number }, lift = true) => toCartesian(p.lat, p.lon, GLOBE_RADIUS * (1.004 + (lift ? Math.min(p.alt, 21340) / 21340 : 0) * 0.04));
    const low = hexToRgb('#38bdf8');
    const high = hexToRgb('#ffe066');
    const lineV: number[] = [];
    const lineC: number[] = [];
    const dropV: number[] = [];
    points.forEach((p, i) => {
      const k = Math.min(1, p.alt / 14000);
      const c = [0, 1, 2].map((j) => low[j] + (high[j] - low[j]) * k);
      if (i > 0 && p.t - points[i - 1].t <= gapSec) {
        const q = points[i - 1];
        const kq = Math.min(1, q.alt / 14000);
        lineV.push(...pos(q), ...pos(p));
        lineC.push(...[0, 1, 2].map((j) => low[j] + (high[j] - low[j]) * kq), ...c);
      }
      if (i % 6 === 0) dropV.push(...pos(p, false), ...pos(p));
    });
    const group = new THREE.Group();
    const lg = new LineSegmentsGeometry();
    lg.setPositions(lineV);
    lg.setColors(toLinear(lineC));
    const lm = new LineMaterial({ linewidth: TRACK_LINE_PX, vertexColors: true, transparent: true, opacity: 0.95, depthWrite: false });
    if (lineV.length) group.add(new LineSegments2(lg, lm));
    const dg = new THREE.BufferGeometry();
    dg.setAttribute('position', new THREE.Float32BufferAttribute(dropV, 3));
    group.add(new THREE.LineSegments(dg, new THREE.LineBasicMaterial({ color: 0xffe066, transparent: true, opacity: 0.18, depthWrite: false })));
    // One dot per fix (colored by altitude) plus a larger gold head marker on the newest fix.
    const n = points.length;
    const dotV = new Float32Array(n * 3);
    const dotC = new Float32Array(n * 3);
    const dotS = new Float32Array(n).fill(2.5);
    points.forEach((p, i) => {
      const k = Math.min(1, p.alt / 14000);
      dotV.set(pos(p), i * 3);
      dotC.set([0, 1, 2].map((j) => low[j] + (high[j] - low[j]) * k), i * 3);
    });
    dotC.set(high, (n - 1) * 3);
    dotS[n - 1] = 8;
    const head = new THREE.BufferGeometry();
    head.setAttribute('position', new THREE.BufferAttribute(dotV, 3));
    head.setAttribute('aColor', new THREE.BufferAttribute(dotC, 3));
    head.setAttribute('aSize', new THREE.BufferAttribute(dotS, 1));
    head.setAttribute('aState', new THREE.BufferAttribute(new Float32Array(n).fill(1), 1));
    group.add(new THREE.Points(head, this.markMat));
    group.children.forEach((c) => ((c as THREE.Object3D).frustumCulled = false));
    this.track = group;
    scene.add(group);
  }

  // ---- Camera ----

  focus(lat: number, lon: number, altitude = 1.9) {
    this.pauseRotate();
    this.globe.pointOfView({ lat, lng: lon, altitude }, 1100);
  }

  /** Shift the globe up by half of `px` so it stays centred in the part of the screen a bottom sheet leaves free. */
  setBottomInset(px: number) {
    const cam = this.globe.camera() as THREE.PerspectiveCamera;
    const w = this.el.clientWidth;
    const h = this.el.clientHeight;
    if (px > 0) cam.setViewOffset(w, h, 0, px / 2, w, h);
    else cam.clearViewOffset();
    cam.updateProjectionMatrix();
  }

  resetView() {
    this.globe.pointOfView({ lat: 28, lng: -25, altitude: 2.6 }, 1200);
    this.scheduleResume();
  }

  setAutoRotate(on: boolean) {
    this.rotateWanted = on;
    (this.globe.controls() as { autoRotate: boolean }).autoRotate = on;
  }

  private pauseRotate() {
    clearTimeout(this.resumeTimer);
    (this.globe.controls() as { autoRotate: boolean }).autoRotate = false;
  }

  private scheduleResume() {
    clearTimeout(this.resumeTimer);
    if (!this.rotateWanted) return;
    this.resumeTimer = window.setTimeout(() => {
      if (!this.selected) (this.globe.controls() as { autoRotate: boolean }).autoRotate = true;
    }, 8000);
  }

  // ---- Picking ----

  private queuePick() {
    if (this.pickQueued) return;
    this.pickQueued = true;
    requestAnimationFrame(() => {
      this.pickQueued = false;
      if (this.pointer.inside) this.setHover(this.pick());
    });
  }

  private setHover(h: Hover) {
    const same =
      h === this.lastHover ||
      (h && this.lastHover && h.kind === this.lastHover.kind && (h.kind === 'station' ? h.station === (this.lastHover as typeof h).station : h.index === (this.lastHover as typeof h).index));
    this.lastHover = h;
    this.el.style.cursor = this.surfacePick ? 'crosshair' : h ? 'pointer' : '';
    if (!same || h) {
      const r = this.el.getBoundingClientRect();
      this.hooks.onHover(h, this.pointer.x + r.left, this.pointer.y + r.top);
    }
    this.arcMat.uniforms.uHover.value = h?.kind === 'arc' ? h.index : -1;
  }

  private pick(): Hover {
    const camera = this.globe.camera() as THREE.PerspectiveCamera;
    const w = this.el.clientWidth;
    const h = this.el.clientHeight;
    const camLen = camera.position.length();
    const camDir = camera.position.clone().normalize();
    const horizon = GLOBE_RADIUS / camLen;
    const v = new THREE.Vector3();
    const { x: mx, y: my } = this.pointer;
    const project = (p: THREE.Vector3) => {
      v.copy(p).project(camera);
      return { x: (v.x * 0.5 + 0.5) * w, y: (-v.y * 0.5 + 0.5) * h };
    };

    let best: Hover = null;
    const fine = !window.matchMedia('(pointer: coarse)').matches;
    let bestD = fine ? 16 : 24;
    for (const st of this.stations.values()) {
      if (!st.visible || st.unit.dot(camDir) < horizon + 0.01) continue;
      v.copy(st.unit).multiplyScalar(GLOBE_RADIUS * 1.003);
      const p = project(v.clone());
      const d = Math.hypot(p.x - mx, p.y - my);
      if (d < bestD) ((bestD = d), (best = { kind: 'station', station: st }));
    }
    if (best) return best;

    bestD = fine ? 14 : 22;
    const tmp = new THREE.Vector3();
    this.spots.forEach((s, i) => {
      if (!this.isShown(s.band)) return;
      if (this.selected && s.tx !== this.selected && s.rx !== this.selected) return;
      const m = this.mids[i];
      if (tmp.copy(m).normalize().dot(camDir) < horizon + 0.02) return;
      const p = project(m);
      const d = Math.hypot(p.x - mx, p.y - my);
      if (d < bestD) ((bestD = d), (best = { kind: 'arc', index: i }));
    });
    return best;
  }

  /** While set, a click on the globe reports its lat/lon instead of selecting stations. Pass null to stop. */
  setSurfacePicker(cb: ((lat: number, lon: number) => void) | null) {
    this.surfacePick = cb;
    this.el.style.cursor = cb ? 'crosshair' : '';
  }

  private surfacePoint(clientX: number, clientY: number): { lat: number; lon: number } | null {
    const r = this.el.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.globe.camera());
    const hit = ray.ray.intersectSphere(new THREE.Sphere(new THREE.Vector3(), GLOBE_RADIUS), new THREE.Vector3());
    return hit ? fromCartesian(hit.x, hit.y, hit.z) : null;
  }

  getSpot(i: number): Spot | undefined {
    return this.spots[i];
  }

  indexOfSpot(id: number): number {
    return this.spots.findIndex((s) => s.id === id);
  }
}
