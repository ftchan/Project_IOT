import {
  Box3, Color, Group, Matrix4, Mesh, Object3D, OrthographicCamera, PlaneGeometry,
  Scene, ShaderMaterial, Vector2, Vector3,
} from "three";
import { getEffectiveTheme } from "../ui/theme";
import { MonitorLabels, type DeviceLabel } from "./MonitorLabels";

const haloOpacity = .84;

const floorMaterial = (isDark: boolean) => new ShaderMaterial({
  transparent: true, depthWrite: false,
  uniforms: {
    uShift: { value: new Vector3() },
    uBufferSize: { value: new Vector2(1, 1) },
    uTime: { value: 0 },
    uDark: { value: isDark ? 1.0 : 0.0 },
  },
  vertexShader: `
    varying vec3 world;
    void main() {
      world = (modelMatrix * vec4(position, 1.0)).xyz;
      gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
    }
  `,
  fragmentShader: `
    uniform vec3 uShift;
    uniform vec2 uBufferSize;
    uniform float uTime;
    uniform float uDark;
    varying vec3 world;

    float topoHeight(vec2 p) {
      vec2 q = p * 0.68;
      float w1 = sin(q.x * 1.08 + 0.55 * cos(q.y * 0.96));
      float w2 = cos(q.y * 1.24 - 0.58 * sin(q.x * 0.84));
      float w3 = sin((q.x * 0.85 - q.y * 0.75) * 0.92 + 1.15);
      float basin = 0.24 * length(p * vec2(0.74, 0.96));
      return 0.44 * w1 + 0.34 * w2 + 0.24 * w3 + basin;
    }

    void main() {
      vec2 p = world.xz - uShift.xz;
      float r2 = dot(p, p);
      float dist = length(p * vec2(.82, 1.0));
      float worldFade = 1.0 - smoothstep(4.0, 10.2, dist);
      vec2 viewport = gl_FragCoord.xy / uBufferSize;
      vec2 screen = 2.0 * (viewport - vec2(.5, .48));
      float radialFade = 1.0 - smoothstep(.32, 1.05, dot(screen, screen));
      float horizonFade = 1.0 - .72 * smoothstep(.36, .95, viewport.y);
      float mask = worldFade * radialFade * horizonFade;
      if (mask <= 0.002) discard;

      // Topographic contour field without square grid.
      float elevation = topoHeight(p);
      float cMinor = elevation * 9.0;
      float cMajor = elevation * 3.0;
      float dMinor = abs(fract(cMinor - 0.5) - 0.5) / max(fwidth(cMinor), 0.001);
      float dMajor = abs(fract(cMajor - 0.5) - 0.5) / max(fwidth(cMajor), 0.001);
      float minorContour = 1.0 - smoothstep(0.45, 1.42, dMinor);
      float majorContour = 1.0 - smoothstep(0.42, 1.38, dMajor);
      float contourHalo = 1.0 - smoothstep(0.3, 6.2, dMajor);
      float minorHalo = 1.0 - smoothstep(0.4, 3.4, dMinor);

      // Flowing wave pulses along topographic contours.
      float cos2 = (p.x * p.x - p.y * p.y) / max(r2, 0.16);
      float wRadial = 0.5 + 0.5 * sin(dist * 1.65 - uTime * 1.8 + 0.65 * cos2);
      float wStream = 0.5 + 0.5 * sin(dot(p, vec2(0.78, -0.62)) * 1.25 - uTime * 1.55 + elevation * 3.1);
      float wCounter = 0.5 + 0.5 * cos(dot(p, vec2(-0.55, -0.82)) * 1.05 + uTime * 1.25 - elevation * 2.4);
      float wScan = 0.5 + 0.5 * cos(dist * 1.15 - uTime * 1.35);
      float radialWave = wRadial * wRadial * wRadial;
      float streamWave = wStream * wStream * wStream;
      float counterWave = wCounter * wCounter;
      counterWave = counterWave * counterWave;
      float scanRing = wScan * wScan;
      scanRing = scanRing * scanRing;
      float flowPulse = clamp(0.74 * radialWave + 0.68 * streamWave + 0.50 * counterWave, 0.0, 1.0);

      // Endfield palette:
      // Light theme: crisp obsidian ink lines (#161616) + graphite minor lines + restrained acid-yellow (#FFFA00) ridge wash.
      // Dark theme: technical graphite lines igniting into crisp acid-yellow (#FFFA00) along active flow crests.
      vec3 lightMinor = vec3(0.34, 0.34, 0.32);
      vec3 lightMajor = vec3(0.086, 0.086, 0.082);
      vec3 lightAcid = vec3(0.96, 0.94, 0.02);

      vec3 darkMinor = vec3(0.30, 0.30, 0.29);
      vec3 darkMajor = vec3(0.52, 0.52, 0.49);
      vec3 darkAcid = vec3(1.0, 0.98, 0.0);

      vec3 baseLineLight = mix(lightMinor, lightMajor, majorContour);
      vec3 baseLineDark = mix(darkMinor, darkMajor, majorContour);

      vec3 pulseLineLight = mix(baseLineLight, lightMajor, clamp(flowPulse * 1.15, 0.0, 1.0));
      vec3 pulseLineDark = mix(baseLineDark, darkAcid, clamp(flowPulse * 1.25, 0.0, 1.0));

      vec3 lineColor = mix(pulseLineLight, pulseLineDark, uDark);
      vec3 haloColor = mix(lightAcid, darkAcid, uDark);
      vec3 washColor = mix(vec3(0.98, 0.96, 0.14), vec3(0.95, 0.92, 0.02), uDark);

      float baseLineAlpha = mix(0.155, 0.19, uDark) * minorContour + mix(0.34, 0.38, uDark) * majorContour;
      float flowLineAlpha = (mix(0.20, 0.32, uDark) * minorContour + mix(0.42, 0.68, uDark) * majorContour) * flowPulse;
      float haloAlpha = (0.045 * minorHalo + mix(0.24, 0.22, uDark) * contourHalo) * (0.14 + 0.95 * flowPulse);

      float keyPool = 1.0 - smoothstep(0.0, 4.4, length((p - vec2(-0.55, 0.35)) * vec2(0.76, 1.0)));
      float sweepBand = smoothstep(0.65, 3.4, dist) * (1.0 - smoothstep(3.4, 8.2, dist));
      float elevStep = smoothstep(0.08, 0.92, fract(cMajor));

      float lineTotal = (baseLineAlpha + flowLineAlpha) * mask;
      float haloTotal = haloAlpha * mask;
      float washStrength = mix(0.095, 0.065, uDark);
      float washTotal = (0.045 * keyPool + 0.048 * elevStep * sweepBand + washStrength * scanRing * sweepBand) * mask;

      float alpha = clamp(lineTotal + haloTotal + washTotal, 0.0, 1.0);
      vec3 color = (lineColor * lineTotal + haloColor * haloTotal + washColor * washTotal) / max(alpha, 0.0001);

      gl_FragColor = vec4(color, alpha);
      #include <colorspace_fragment>
    }
  `,
});

const contactPadding = .64;

const contactMaterial = (isDark: boolean) => new ShaderMaterial({
  transparent: true, depthWrite: false,
  uniforms: {
    uHalfSize: { value: new Vector2() },
    uPadding: { value: contactPadding },
    uColor: { value: new Color(isDark ? "#000000" : "#161616") },
  },
  vertexShader: `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: `
    uniform vec2 uHalfSize;
    uniform float uPadding;
    uniform vec3 uColor;
    varying vec2 vUv;
    void main() {
      vec2 p = abs(vUv * 2.0 - 1.0) * (uHalfSize + uPadding);
      vec2 q = p - max(uHalfSize - vec2(.18, .11), vec2(.01));
      float distanceToBase = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
      float spill = 1.0 - smoothstep(-.14, .60, distanceToBase);
      float contact = 1.0 - smoothstep(-.24, .28, distanceToBase);
      gl_FragColor = vec4(uColor, .062 * spill + .135 * contact);
      #include <colorspace_fragment>
    }
  `,
});

export class MonitorEffects {
  private readonly group = new Group();
  private readonly labels: MonitorLabels;
  private readonly floor: Mesh<PlaneGeometry, ShaderMaterial>;
  private readonly contactShadow: Mesh<PlaneGeometry, ShaderMaterial>;
  private readonly stageHalo: Mesh<PlaneGeometry, ShaderMaterial>;
  private elapsed = 0;
  private readonly motion = matchMedia("(prefers-reduced-motion: reduce)");

  constructor(host: HTMLElement, scene: Scene) {
    const isDark = getEffectiveTheme() === "dark";
    this.labels = new MonitorLabels(host);
    this.floor = new Mesh(new PlaneGeometry(28, 28), floorMaterial(isDark));
    this.contactShadow = new Mesh(new PlaneGeometry(2, 2).rotateX(-Math.PI / 2), contactMaterial(isDark));
    this.stageHalo = new Mesh(new PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: {
        uFillColor: { value: new Color("#fffa00") },
        uCornerColor: { value: new Color(isDark ? "#fff85a" : "#aa8206") },
        uOpacity: { value: haloOpacity },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uFillColor;
        uniform vec3 uCornerColor;
        uniform float uOpacity;
        varying vec2 vUv;
        void main() {
          vec2 p = abs(vUv * 2.0 - 1.0);
          float extent = max(p.x, p.y);
          float wash = (1.0 - smoothstep(.24, .94, extent)) * .19;
          float edge = abs(extent - .82);
          float line = 1.0 - smoothstep(.012, .012 + fwidth(extent), edge);
          float tips = smoothstep(.58, .63, min(p.x, p.y));
          float corner = line * tips * .78;
          float alpha = uOpacity * clamp(wash + corner, 0.0, 1.0);
          vec3 color = (uFillColor * wash + uCornerColor * corner) / max(wash + corner, 0.0001);
          gl_FragColor = vec4(color, alpha);
          #include <colorspace_fragment>
        }
      `,
    }));

    this.floor.rotation.x = -Math.PI * .5;
    this.floor.renderOrder = -2;
    this.contactShadow.renderOrder = -1;
    this.contactShadow.visible = false;
    this.stageHalo.visible = false;
    this.group.add(this.floor, this.contactShadow, this.stageHalo);
    scene.add(this.group);
  }

  setTheme(isDark: boolean) {
    this.floor.material.uniforms.uDark.value = isDark ? 1.0 : 0.0;
    this.contactShadow.material.uniforms.uColor.value.set(isDark ? "#000000" : "#161616");
    this.stageHalo.material.uniforms.uCornerColor.value.set(isDark ? "#fff85a" : "#aa8206");
  }

  setLayout(table: Object3D | null, devices: readonly DeviceLabel[]) {
    const origin = table?.getWorldPosition(new Vector3()) ?? new Vector3();
    this.floor.visible = devices.length > 0;
    this.positionFloor(origin);
    this.contactShadow.visible = false;
    if (table) this.positionTableEffects(table);
    this.labels.setDevices(devices);
  }

  setTraceFloor(origin: Vector3) {
    this.positionFloor(origin);
    this.floor.visible = true;
    this.contactShadow.visible = this.stageHalo.visible = false;
    this.labels.setDevices([]);
    this.labels.setStage(null, 0, "", false);
  }

  private positionFloor(origin: Vector3) {
    this.floor.position.set(origin.x, origin.y - .021, origin.z);
    this.floor.material.uniforms.uShift.value.copy(origin);
  }

  private positionTableEffects(table: Object3D) {
    // Measure the bench in its own frame so the floor effects follow rotation and scale.
    const inverse = table.matrixWorld.clone().invert();
    const transform = new Matrix4();
    const bounds = new Box3();
    const part = new Box3();
    table.traverseVisible(object => {
      if (!(object instanceof Mesh)) return;
      if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
      const geometryBounds = object.geometry.boundingBox;
      if (geometryBounds) bounds.union(part.copy(geometryBounds).applyMatrix4(transform.multiplyMatrices(inverse, object.matrixWorld)));
    });
    if (bounds.isEmpty()) return;

    const halfSize = bounds.getSize(new Vector3()).multiply(table.getWorldScale(new Vector3())).multiplyScalar(.5);
    const center = table.localToWorld(bounds.getCenter(new Vector3()));
    const axis = new Vector3().setFromMatrixColumn(table.matrixWorld, 0);
    const halfWidth = Math.abs(halfSize.x);
    const halfDepth = Math.abs(halfSize.z);
    const yaw = Math.atan2(-axis.z, axis.x);
    this.contactShadow.position.set(center.x, this.floor.position.y + .001, center.z);
    this.contactShadow.rotation.y = yaw;
    this.contactShadow.scale.set(halfWidth + contactPadding, 1, halfDepth + contactPadding);
    this.contactShadow.material.uniforms.uHalfSize.value.set(halfWidth, halfDepth);
    this.contactShadow.visible = true;
  }

  setStage(at: Vector3 | null, size: readonly [number, number, number], label: string, warm: boolean, elapsed: number) {
    this.elapsed = elapsed;
    this.stageHalo.visible = !!at;
    const [width, height, depth] = size;
    this.labels.setStage(at, height * .54, label, warm);
    if (!at) return;

    this.stageHalo.scale.set(width * 1.2, 1, depth * 1.2);
    // Offset the indicator from the contact plane while keeping it below the PCB's top.
    this.stageHalo.position.set(at.x, at.y + .002, at.z);
  }

  resize(width: number, height: number, bufferWidth: number, bufferHeight: number, labelRight: number, labelTop: number) {
    this.labels.resize(width, height, labelRight, labelTop);
    this.floor.material.uniforms.uBufferSize.value.set(Math.max(1, bufferWidth), Math.max(1, bufferHeight));
  }

  update(camera: OrthographicCamera, clockSeconds = this.elapsed) {
    const reduceMotion = this.motion.matches;
    const haloPhase = this.elapsed * (2 * Math.PI / 3.2);
    this.floor.material.uniforms.uTime.value = reduceMotion ? 0 : clockSeconds;
    this.stageHalo.material.uniforms.uOpacity.value = reduceMotion
      ? haloOpacity
      : haloOpacity - .05 * Math.cos(haloPhase);
    this.labels.update(camera);
  }

  dispose() {
    this.group.removeFromParent();
    this.labels.dispose();
    this.group.traverse(child => {
      if (child instanceof Mesh) {
        child.geometry.dispose();
        child.material.dispose();
      }
    });
  }
}
