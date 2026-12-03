import * as THREE from 'three';
import { feature } from 'topojson-client';
import type { GeometryCollection, Topology } from 'topojson-specification';
import type { Feature, FeatureCollection, MultiPolygon, Polygon } from 'geojson';

type LandCollection = FeatureCollection<Polygon | MultiPolygon>;

const W = 4096;
const H = 2048;

function traceRings(ctx: CanvasRenderingContext2D, land: LandCollection, w: number, h: number) {
  ctx.beginPath();
  for (const f of land.features as Feature<Polygon | MultiPolygon>[]) {
    const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    for (const poly of polys) {
      for (const ring of poly) {
        ring.forEach(([lon, lat], i) => {
          const x = ((lon + 180) / 360) * w;
          const y = ((90 - lat) / 180) * h;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.closePath();
      }
    }
  }
}

/**
 * Paints an equirectangular texture: deep-navy ocean, faint graticule and land as a
 * halftone dot grid. Dots are stretched by 1/cos(lat) so they look round on the sphere.
 */
export async function makeEarthTexture(): Promise<THREE.CanvasTexture> {
  const topo = (await import('world-atlas/land-50m.json')).default as unknown as Topology;
  const land = feature(topo, topo.objects.land as GeometryCollection) as unknown as LandCollection;

  // Land mask at lower resolution for dot sampling.
  const mw = 2048;
  const mh = 1024;
  const mask = document.createElement('canvas');
  mask.width = mw;
  mask.height = mh;
  const mctx = mask.getContext('2d', { willReadFrequently: true })!;
  mctx.fillStyle = '#fff';
  traceRings(mctx, land, mw, mh);
  mctx.fill('evenodd');
  const px = mctx.getImageData(0, 0, mw, mh).data;
  const isLand = (lon: number, lat: number) => {
    const x = Math.min(mw - 1, Math.max(0, Math.floor(((lon + 180) / 360) * mw)));
    const y = Math.min(mh - 1, Math.max(0, Math.floor(((90 - lat) / 180) * mh)));
    return px[(y * mw + x) * 4 + 3] > 127;
  };

  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#0b1224';
  ctx.fillRect(0, 0, W, H);

  // Graticule every 15 degrees.
  ctx.strokeStyle = 'rgba(130,160,255,0.07)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  for (let lon = -180; lon <= 180; lon += 15) {
    const x = ((lon + 180) / 360) * W;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, H);
  }
  for (let lat = -75; lat <= 75; lat += 15) {
    const y = ((90 - lat) / 180) * H;
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
  }
  ctx.stroke();

  // Land: faint fill, crisp coastline, dot grid on top.
  traceRings(ctx, land, W, H);
  ctx.fillStyle = 'rgba(70,95,170,0.16)';
  ctx.fill('evenodd');
  ctx.strokeStyle = 'rgba(140,170,255,0.35)';
  ctx.lineWidth = 1.4;
  ctx.stroke();

  const step = 1.1; // degrees between dot rows
  const pxPerDeg = W / 360;
  ctx.fillStyle = 'rgba(150,180,255,0.62)';
  for (let lat = -88; lat <= 88; lat += step) {
    const cos = Math.max(0.05, Math.cos((lat * Math.PI) / 180));
    const lonStep = step / cos;
    const y = ((90 - lat) / 180) * H;
    const ry = 0.2 * pxPerDeg;
    const rx = Math.min(ry / cos, ry * 6);
    for (let lon = -180; lon < 180; lon += lonStep) {
      if (!isLand(lon, lat)) continue;
      const x = ((lon + 180) / 360) * W;
      ctx.beginPath();
      ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  tex.anisotropy = 8;
  tex.wrapS = THREE.RepeatWrapping;
  return tex;
}

const vertex = /* glsl */ `
varying vec2 vUv;
varying vec3 vWorldN;
varying vec3 vViewN;
void main() {
  vUv = uv;
  vWorldN = normalize(mat3(modelMatrix) * position);
  vViewN = normalize(normalMatrix * normal);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const fragment = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uSun;
uniform float uNight; // 0 disables the day/night shading
varying vec2 vUv;
varying vec3 vWorldN;
varying vec3 vViewN;
void main() {
  vec3 tex = texture2D(uMap, vUv).rgb;
  float s = dot(normalize(vWorldN), uSun);
  float night = smoothstep(0.10, -0.16, s) * uNight;
  vec3 col = tex * mix(1.35, 0.42, night);
  col += vec3(0.020, 0.045, 0.100) * (1.0 - night) * uNight;
  float term = exp(-pow(s * 7.0, 2.0)) * 0.22 * uNight;
  col += vec3(0.30, 0.45, 1.0) * term;
  float rim = pow(1.0 - clamp(vViewN.z, 0.0, 1.0), 3.0);
  col += vec3(0.20, 0.35, 0.90) * rim * 0.35;
  gl_FragColor = vec4(col, 1.0);
}`;

export function makeEarthMaterial(map: THREE.Texture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uMap: { value: map }, uSun: { value: new THREE.Vector3(1, 0, 0) }, uNight: { value: 1 } },
    vertexShader: vertex,
    fragmentShader: fragment,
  });
}
