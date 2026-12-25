// An office at night. Each lit window is one real change that somebody has to check. t is the place in the story.
import * as T from "three";
import { clamp, ease, mix, part, spot, windowAt, ASKED, LOCKED, COLS, ROWS, PX, PY, LOBBY, WIDE, HIGH } from "./lights.js";

/** The camera's stops: [moment, x, y, how much of the building's height it sees]. */
const [AX, AY] = spot(ASKED), [KX, KY] = spot(LOCKED), MID = HIGH / 2 + 0.35;
const STOPS = [[0, 0, MID, 1], [1.95, 0, MID, 1], [2.45, 0, 2.1, 0.56], [6.15, 0, 2.1, 0.56], [6.65, KX, KY, 0.2], [7.85, KX, KY, 0.2], [8.25, 0, 1.7, 0.42], [9.2, 0, 1.7, 0.42], [9.6, 0, MID, 1], [10.75, 0, MID, 1], [11.35, AX, AY, 0.075], [13.45, AX, AY, 0.075], [13.95, 0, MID, 1], [99, 0, MID, 1]];
const camAt = (t) => { const i = Math.max(1, STOPS.findIndex((s) => s[0] > t)), a = STOPS[i - 1], b = STOPS[i], k = ease(part(t, a[0], b[0])); return [mix(a[1], b[1], k), mix(a[2], b[2], k), a[3] * (b[3] / a[3]) ** k]; };

export function start(renderer) {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(24, 1, 0.5, 200);
  scene.background = new T.Color("#0f1830"); renderer.shadowMap.enabled = true; renderer.shadowMap.type = T.PCFShadowMap;
  const moon = new T.DirectionalLight("#a9bcf0", 1.5); moon.position.set(-9, 15, 12); moon.castShadow = true; moon.shadow.mapSize.set(2048, 2048); moon.shadow.bias = -0.0006; moon.shadow.normalBias = 0.03; moon.shadow.radius = 4;
  Object.assign(moon.shadow.camera, { left: -12, right: 12, top: 12, bottom: -8, near: 1, far: 50 }); scene.add(moon, new T.HemisphereLight("#7f93cc", "#2c2a3a", 0.9));
  const std = (color, o = {}) => new T.MeshStandardMaterial({ color, roughness: 0.9, ...o });
  const wall = std("#5a6a99"), trim = std("#7484b5"), dark = std("#1a233f"), steel = std("#8f9bb5", { roughness: 0.5 });
  const box = (w, h, d, mat, x, y, z, parent = scene) => { const m = new T.Mesh(new T.BoxGeometry(w, h, d), mat); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; parent.add(m); return m; };

  // ---- The building: pillars and bands in front, so each window is a real recess ----
  box(WIDE, HIGH, 4, dark, 0, HIGH / 2, -2.6); for (const s of [-1, 1]) box(0.3, HIGH, 4.6, wall, s * (WIDE / 2), HIGH / 2, -2.3);
  for (let c = 0; c <= COLS; c++) box(0.45, ROWS * PY, 0.6, wall, (c - COLS / 2) * PX, LOBBY + ROWS * PY / 2, -0.3);
  for (let r = 0; r <= ROWS; r++) box(WIDE, 0.46, 0.64, wall, 0, LOBBY + r * PY, -0.3);
  box(WIDE + 0.5, 0.3, 5, trim, 0, HIGH, -2.3); box(1.6, 1, 1.4, wall, -3.4, HIGH + 0.6, -2.4); box(0.08, 1.8, 0.08, steel, 3.6, HIGH + 1, -2.2);
  for (const s of [-1, 1]) box(WIDE / 2 - 1.15, LOBBY, 0.5, wall, s * (WIDE / 4 + 0.57), LOBBY / 2, -0.3); // the ground floor, with a gap for the door
  box(2.7, 0.18, 1.2, trim, 0, LOBBY - 0.28, 0.4);
  box(80, 0.2, 40, std("#202a4a"), 0, -0.1, 0); box(80, 0.14, 2.6, std("#333f66"), 0, 0.05, 1);
  for (const [x, w, h, z] of [[-13, 7, 7, -6], [13.5, 8, 12, -8], [-21, 8, 13, -10], [23, 9, 8, -7]]) box(w, h, 5, std("#1b2547"), x, h / 2, z);

  // ---- Light behind the glass, and the person who stays to check ----
  const canvas = (w, h, draw) => { const c = document.createElement("canvas"); c.width = w; c.height = h; draw(c.getContext("2d")); const map = new T.CanvasTexture(c); map.colorSpace = T.SRGBColorSpace; map.anisotropy = 4; return map; };
  const inst = (geo, mat, n) => { const m = new T.InstancedMesh(geo, mat, n); m.frustumCulled = false; scene.add(m); return m; };
  const glass = inst(new T.PlaneGeometry(1.02, 1.06), new T.MeshBasicMaterial(), 40);
  const person = inst(new T.PlaneGeometry(0.96, 0.8), new T.MeshBasicMaterial({ transparent: true, side: T.DoubleSide, map: canvas(256, 212, (g) => { g.fillStyle = "#3a2412"; g.fillRect(0, 176, 256, 36); g.fillRect(150, 92, 84, 60); g.fillRect(186, 150, 12, 28); g.beginPath(); g.arc(84, 70, 27, 0, 7); g.fill(); g.beginPath(); g.moveTo(34, 178); g.quadraticCurveTo(36, 104, 84, 102); g.quadraticCurveTo(128, 104, 132, 178); g.fill(); g.lineWidth = 15; g.lineCap = "round"; g.strokeStyle = "#3a2412"; g.beginPath(); g.moveTo(112, 132); g.lineTo(152, 170); g.stroke(); }) }), 40);
  const halo = inst(new T.PlaneGeometry(3, 3), new T.MeshBasicMaterial({ transparent: true, depthWrite: false, blending: T.AdditiveBlending, map: canvas(128, 128, (g) => { const r = g.createRadialGradient(64, 64, 6, 64, 64, 64); r.addColorStop(0, "rgba(255,255,255,.55)"); r.addColorStop(0.45, "rgba(255,255,255,.14)"); r.addColorStop(1, "rgba(255,255,255,0)"); g.fillStyle = r; g.fillRect(0, 0, 128, 128); }) }), 40);
  halo.position.z = 0.75; halo.renderOrder = 4;
  const OFF = new T.Color("#111a33"), WARM = new T.Color("#ffb648"), CALM = new T.Color("#2f5a70"), RED = new T.Color("#ff3b26"), COLD = new T.Color("#8195cc"), BLACK = new T.Color(0), tint = new T.Color(), m4 = new T.Matrix4(), q = new T.Quaternion(), p = new T.Vector3(), s = new T.Vector3();
  const each = Array.from({ length: 40 }, (_, i) => spot(i)); each.forEach(([x, y], i) => { glass.setMatrixAt(i, m4.makeTranslation(x, y, -0.55)); halo.setMatrixAt(i, m4.makeTranslation(x, y, -0.62)); });

  // ---- The door, the password as a red key, and the shutter ----
  const inside = new T.Mesh(new T.PlaneGeometry(2.2, 2.1), new T.MeshBasicMaterial({ color: "#0b1226" })); inside.position.set(0, 1.05, -0.56); scene.add(inside);
  const doors = [-1, 1].map((d) => { const g = new T.Group(); g.position.set(d * 1.06, 0, -0.2); scene.add(g); box(1.02, 1.98, 0.08, std("#6f7fae", { roughness: 0.4 }), -d * 0.52, 1.02, 0, g); box(0.06, 0.5, 0.12, steel, -d * 0.9, 1, 0.06, g); return g; });
  const key = new T.Group(), red = std("#ff3b26", { emissive: "#c41f0e", emissiveIntensity: 0.9, roughness: 0.4 }); scene.add(key);
  const bow = new T.Mesh(new T.TorusGeometry(0.34, 0.1, 14, 36), red); bow.position.x = -0.62; key.add(bow); box(1.15, 0.17, 0.17, red, 0.28, 0, 0, key); box(0.15, 0.32, 0.15, red, 0.55, -0.2, 0, key); box(0.15, 0.24, 0.15, red, 0.78, -0.16, 0, key);
  const glare = new T.PointLight("#ff3b26", 0, 9, 1.6); key.add(glare);
  const rod = (r, h, x, y, z, parent, flat) => { const m = new T.Mesh(new T.CylinderGeometry(r, r, h, 12), steel); m.position.set(x, y, z); if (flat) m.rotation.z = Math.PI / 2; m.castShadow = true; parent.add(m); };
  const grille = new T.Group(); scene.add(grille); for (let i = 0; i < 9; i++) rod(0.035, 2.05, (i - 4) * 0.26, 1.03, 0.1, grille); for (const y of [0.1, 1.03, 1.95]) rod(0.045, 2.2, 0, y, 0.1, grille, true);
  const lock = box(0.42, 0.36, 0.16, std("#ffcf3f", { roughness: 0.5, emissive: "#7a5a00", emissiveIntensity: 0.6 }), 0, 1, 0.24, grille), loop = new T.Mesh(new T.TorusGeometry(0.14, 0.04, 10, 24, Math.PI), steel); loop.position.set(0, 1.18, 0.24); grille.add(loop); lock.castShadow = false;
  // the password, behind bars in its window
  const cell = new T.Group(); cell.position.set(KX, KY, 0); scene.add(cell); for (let i = 0; i < 5; i++) rod(0.025, 1.06, (i - 2) * 0.2, 0, -0.08, cell); const kept = key.clone(); kept.remove(kept.children.find((c) => c.isLight)); kept.scale.setScalar(0.36); kept.visible = true; cell.add(kept);
  // eight more traps, as red parcels
  const parcels = Array.from({ length: 8 }, () => { const g = new T.Group(); box(0.42, 0.4, 0.4, std("#d8341f", { emissive: "#7a1408", emissiveIntensity: 0.8 }), 0, 0, 0, g); box(0.07, 0.41, 0.41, std("#ffb3a3"), 0, 0, 0, g); scene.add(g); return g; });
  const alarm = new T.PointLight("#ff3b26", 0, 9, 1.6); alarm.position.set(0, 1.4, 2.5); scene.add(alarm);

  let wide = 1, high = 1, all = 14;
  /** Draws the moment t and says where, on the canvas, the window of the Slack message is. */
  function frame(t) {
    const [cx, cy, zoom] = camAt(t), near = t > 10 ? clamp((1 - zoom) / 0.925) : 0;
    each.forEach(([x, y], i) => {
      const { lit, calm, red: r, vault } = windowAt(i, t); tint.copy(OFF).lerp(CALM, calm).lerp(WARM, lit).lerp(RED, r).lerp(COLD, vault); glass.setColorAt(i, tint);
      tint.copy(BLACK).lerp(CALM, calm * 0.12).lerp(WARM, lit * 0.32).lerp(RED, r); halo.setColorAt(i, tint);
      const up = ease(part(lit, 0.35, 0.9)) * (i === ASKED ? 1 - near : 1); p.set(x, y - 0.13 - (1 - up) * 0.9, -0.5); person.setMatrixAt(i, m4.compose(p, q, s.set(i * 7 % 3 ? 1 : -1, 1, 1).multiplyScalar(up || 1e-4)));
    });
    for (const m of [glass, halo]) m.instanceColor.needsUpdate = true; person.instanceMatrix.needsUpdate = true;
    const open = ease(part(t, 2.42, 2.6)); doors[0].rotation.y = -open * 1.75; doors[1].rotation.y = open * 1.75;
    const out = part(t, 2.5, 3.5); key.visible = out > 0 && out < 1; key.position.set(ease(out) * -2.2, 1.05 + Math.sin(out * 9) * 0.12, -0.4 + out * 6.4); key.rotation.set(0, 0.5 - out * 1.1, Math.sin(out * 7) * 0.22); key.scale.setScalar(0.95); glare.intensity = key.visible ? 14 : 0;
    const down = ease(part(t, 5.5, 5.75)); grille.visible = down > 0; grille.position.y = (1 - down) * 2.1;
    cell.visible = t > 5.9 && t < 8.4; kept.position.set(0.04 + Math.sin(t * 90) * 0.02 * part(t, 7, 7.1) * (1 - part(t, 7.4, 7.5)), 0, -0.34);
    parcels.forEach((g, i) => {
      const k = part(t, 3.95 + i * 0.09, 4.55 + i * 0.09), back = part(t, 8.2 + i * 0.06, 8.42 + i * 0.06), side = (i * 3) % 8 - 3.5;
      if (t < 6) { g.visible = k > 0 && k < 1; g.position.set(side * 0.55 * k + (side > 0 ? 0.1 : -0.1), 0.6 + Math.sin(k * Math.PI) * 1.1, -0.35 + k * 6.6); g.rotation.set(k * 3, k * side, k * 2); }
      else { g.visible = back > 0; g.position.set((i % 4 - 1.5) * 0.5, 0.22 + Math.floor(i / 4) * 0.42 + (1 - back * back) * 2, -0.3); g.rotation.set(0, 0, (i % 3 - 1) * 0.05); }
    });
    alarm.intensity = t < 6 ? 12 * part(t, 3.9, 4.1) * (1 - part(t, 5, 5.4)) : 5 * part(t, 8.2, 8.5) * (1 - part(t, 9.1, 9.4));
    const tall = all * zoom, far = tall / 2 / Math.tan(camera.fov * Math.PI / 360), turn = (0.42 - 0.05 * t) * clamp((zoom - 0.07) / 0.93) ** 0.6;
    camera.position.set(cx + Math.sin(turn) * far, cy + far * 0.05 * (1 - near), Math.cos(turn) * far); camera.lookAt(cx, cy, 0); camera.updateMatrixWorld();
    renderer.render(scene, camera); p.set(AX, AY, -0.5).project(camera); return { at: [(p.x + 1) / 2 * wide, (1 - p.y) / 2 * high] };
  }
  const resize = (w, h) => { wide = w; high = h; renderer.setSize(w, h, false); camera.aspect = w / h; all = Math.max(13, 14.4 / camera.aspect); camera.updateProjectionMatrix(); };
  return { frame, resize, camera, key, parcels, kept, WIDE, HIGH };
}
