import {
  Color, Group, MathUtils, Mesh, PlaneGeometry, PointLight, ShaderMaterial, Vector2,
} from "three";
import type { Gesture } from "./xiaozhiGestures";

const palette = /* glsl */ `
  varying vec2 vUv;
  uniform float uTime, uEnergy;
  uniform vec3 uAqua, uBlue, uIris, uShadow;

  // Approximate a thin luminous stroke with a soft skirt.
  float glow(float d) { return exp2(-d * d); }
`;

// A screen-wide ribbon behind the character. Evaluate the whole family of
// strands analytically so the cost stays constant as the ribbon opens up.
const ribbon = /* glsl */ `
  ${palette}
  uniform vec2 uSize, uFrame;

  vec2 seed(vec2 id) {
    vec3 p = fract(id.xyx * vec3(.1031, .1030, .0973));
    p += dot(p, p.yzx + 33.33);
    return fract((p.xx + p.yz) * p.zy);
  }

  void main() {
    float x = vUv.x;
    float y = (vUv.y * uSize.y - uFrame.x) / uFrame.y;
    float t = uTime * .85;
    float drift = (.58 + .24 * uEnergy) * sin(t);
    float lift = 1.0 + .38 * uEnergy;
    float a = .455 + lift * (.125 * cos(x * 9.0 + .32 + drift) + .054 * sin(x * 16.0 - t));
    float b = .49 + lift * (.106 * sin(x * 12.0 - .98 - drift) + .054 * sin(x * 7.2 + 2.38 + t));
    float spread = abs(b - a);
    float dist = (y - (a + b) * .5) / max(.002, spread);
    float band = dist * 12.0;
    float aa = max(fwidth(band), .001);
    float stroke = glow((fract(band + .5) - .5) / (.63 * aa));
    float envelope = 1.0 - smoothstep(.16, .58, abs(dist));
    float strands = stroke * envelope * (1.0 - smoothstep(.25, .75, aa));
    float edge = y - a;
    float crest = glow(edge / max(fwidth(edge), .001));
    float mist = glow(edge * 17.0) + .42 * glow(dist * 1.6);
    float pulse = pow(max(0.0, cos(x * 12.0 - t * 2.4)), 6.0);
    float power = (.45 * strands + .16 * mist + .38 * crest) * (.87 + .45 * pulse + .36 * uEnergy);
    vec3 hue = mix(uAqua, uIris, smoothstep(.1, .9, x));
    vec3 tint = mix(hue, uBlue, .32 * (1.0 + sin(9.0 * x - t)));

    // Sparse points drift together without blinking or changing their seed.
    vec2 cells = (vUv - .5) * uSize / 94.0 - vec2(.17 * sin(t), t * .21);
    vec2 random = seed(floor(cells));
    float radius = length(fract(cells) - (.18 + .64 * random)) * 94.0;
    float point = glow(radius / (.9 + random.x)) + .18 * glow(radius / 4.5);
    float dust = point * (.05 + .42 * random.y) * smoothstep(.05, .35, vUv.y);
    gl_FragColor = vec4(tint, min(.8, power + dust));
    #include <colorspace_fragment>
  }
`;

// The plinth is on the studio floor, separate from the robot's turntable.
const plinth = /* glsl */ `
  ${palette}

  void main() {
    vec2 p = (vUv - .5) * 3.2;
    float r = length(p);
    float aa = max(.002, fwidth(r));
    float angle = atan(p.y, p.x);
    float phase = angle - .82 * uTime;
    float arc = smoothstep(.05, .22, cos(3.0 * phase + .6));
    float glint = pow(max(0.0, cos(phase * 2.0)), 18.0);
    float edge = glow((r - .91) / (.011 + aa));
    float orbit = glow((r - 1.11) / (.009 + aa)) * (.18 + .76 * arc);
    float track = glow((r - 1.23) / aa) * .26;
    float dashes = glow((r - 1.18) / (.012 + aa)) * smoothstep(.32, .85, cos(angle * 96.0));
    float light = glow((r - .9) * 7.0);
    float halo = glow((r - .8) * 2.7);
    float shadow = glow(length(p * vec2(2.5, 2.8)));

    vec3 hue = mix(uAqua, uIris, .5 + .48 * p.x / max(1.0, r));
    hue = mix(hue, uBlue, .48 + .28 * sin(phase * 2.0));
    vec3 color = mix(hue, vec3(1.0), min(1.0, edge + glint * light + .4 * orbit));
    color = mix(color, uShadow, smoothstep(.0, .48, shadow));
    float body = .19 * halo + (.34 + .21 * glint) * light + .84 * edge;
    float ripple = fract(.56 * uTime);
    float ring = glow((r - .93 - .55 * ripple) / (.012 + aa)) * (1.0 - ripple);
    float opacity = body + orbit + track + .44 * dashes + (.48 + .48 * uEnergy) * ring;
    gl_FragColor = vec4(color, min(1.0, opacity * (1.0 + .24 * uEnergy) + .38 * shadow));
    #include <colorspace_fragment>
  }
`;

export function createReporterStage(canvas: HTMLCanvasElement) {
  const root = new Group();
  const uniforms = {
    uTime: { value: 0 }, uEnergy: { value: 0 }, uSize: { value: new Vector2() },
    uFrame: { value: new Vector2(0, 1) },
    uAqua: { value: new Color() }, uBlue: { value: new Color() },
    uIris: { value: new Color() }, uShadow: { value: new Color() },
  };
  const surface = { transparent: true, depthWrite: false, toneMapped: false, uniforms };
  const wave = new Mesh(new PlaneGeometry(2, 2), new ShaderMaterial({
    ...surface,
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, .999, 1.0);
      }
    `,
    fragmentShader: ribbon,
  }));
  wave.frustumCulled = false;
  wave.renderOrder = -2;

  const floor = new Mesh(new PlaneGeometry(4.4, 2.24), new ShaderMaterial({
    ...surface,
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: plinth,
  }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -2;
  floor.renderOrder = -1;
  const bounce = new PointLight();
  bounce.position.set(-.8, -2, .95);
  root.add(wave, floor, bounce);

  function refreshTheme() {
    const style = getComputedStyle(canvas);
    uniforms.uAqua.value.setStyle(style.getPropertyValue("--stage-aqua").trim());
    uniforms.uBlue.value.setStyle(style.getPropertyValue("--stage-blue").trim());
    uniforms.uIris.value.setStyle(style.getPropertyValue("--stage-iris").trim());
    uniforms.uShadow.value.setStyle(style.getPropertyValue("--stage-shadow").trim());
    bounce.color.copy(uniforms.uAqua.value);
  }
  refreshTheme();
  return {
    root, refreshTheme,
    resize(width: number, height: number, top: number, frameHeight: number) {
      uniforms.uSize.value.set(width, height);
      uniforms.uFrame.value.set(height - top - frameHeight, frameHeight);
    },
    update(time: number, dt: number, gesture: Gesture, talking: boolean) {
      const level = talking || gesture === "speak" ? 1 : gesture === "listen" ? .7 : gesture === "think" ? .4 : 0;
      uniforms.uTime.value = time;
      uniforms.uEnergy.value = MathUtils.damp(uniforms.uEnergy.value, level, 3, dt);
      bounce.intensity = .28 + .15 * uniforms.uEnergy.value;
    },
  };
}
