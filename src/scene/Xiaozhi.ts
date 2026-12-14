import {
  CapsuleGeometry, Color, Euler, Group, MathUtils, MeshBasicMaterial, Quaternion,
  MeshStandardMaterial, SphereGeometry, Vector3,
} from "three";
import { arc, disc, piece, place, shell } from "./robotParts";
import type { Gesture } from "./xiaozhiGestures";

export function createXiaozhi(signal: Color) {
  const enamel = new MeshStandardMaterial({ color: 0xe6e9ec, roughness: .29, metalness: .12 });
  const alloy = new MeshStandardMaterial({ color: 0x939da8, roughness: .31, metalness: .78 });
  const ink = new MeshStandardMaterial({ color: 0x232831, roughness: .38, metalness: .45 });
  const seal = new MeshStandardMaterial({ color: 0x101217, roughness: .68 });
  const glass = new MeshStandardMaterial({ color: 0x0b111b, metalness: .62, roughness: .285, envMapIntensity: .38 });
  const paint = new MeshStandardMaterial({ color: signal, emissive: signal, emissiveIntensity: .16, roughness: .32, metalness: .18 });
  const led = new MeshBasicMaterial({ color: signal, toneMapped: false });
  const root = new Group();
  const neck = place(root, new Group(), 0, .04, 0);
  const head = place(neck, new Group(), 0, .8, 0);

  // Helmet, gasket and curved glass. Local +Z faces the operator.
  shell(head, enamel, 0, 0, 0, 2.18, 1.55, 1.5, .62);
  shell(head, alloy, 0, 0, -.07, 2.185, 1.555, .029, .62);
  shell(head, alloy, 0, 0, .505, 2.025, 1.385, .61, .57);
  shell(head, seal, 0, 0, .535, 1.986, 1.35, .61, .55);
  shell(head, glass, 0, 0, .57, 1.93, 1.29, .61, .53);
  shell(head, ink, 0, 0, -.699, 1.28, .54, .14, .24);
  for (let i = -3; i <= 3; i++) shell(head, alloy, i * .12, 0, -.773, .04, .235, .015, .02).rotation.z = -.26;

  const antenna = place(head, new Group(), .51, .68, -.19);
  disc(antenna, ink, .055, .097, .14, .14);
  disc(antenna, alloy, .215, .034, .24);
  disc(antenna, ink, .316, .062, .074);
  piece(antenna, new SphereGeometry(.111, 32, 20), paint, 0, .411, 0);

  const face = place(head, new Group(), 0, .014, .879);
  const smile = arc(face, led, 0, -.107, .109, -.15, .019);
  const bars = Array.from({ length: 5 }, (_, i) =>
    piece(face, new CapsuleGeometry(.014, .064, 6, 12), led, (i - 2) * .058, -.151, 0));

  // Floating torso with a recessed power module and a split lower cowl.
  disc(root, ink, .005, .32, .24);
  disc(root, paint, -.026, .332, .049);
  disc(root, ink, -1, .448, .16, .437);
  shell(root, enamel, 0, -.556, .006, 1.345, .966, 1.118, .42);
  disc(root, alloy, -1.09, .459, .074, .449);
  disc(root, enamel, -1.16, .451, .07, .412);
  disc(root, seal, -1.229, .406, .072, .358);
  disc(root, led, -1.284, .358, .044, .339);
  disc(root, ink, -1.339, .34, .078, .26);
  shell(root, alloy, 0, -.543, .547, .665, .432, .089, .166);
  shell(root, ink, 0, -.542, .576, .622, .393, .069, .139);
  // The chest emblem is built from three strokes, independent of system fonts.
  const badge = place(root, new Group(), 0, -.543, .617);
  for (const side of [-1, 1]) {
    shell(badge, led, 0, side * .089, 0, .235, .042, .01, .014);
  }
  shell(badge, led, 0, 0, 0, .052, .259, .011, .015).rotation.z = -.837;
  shell(root, ink, 0, -.553, -.543, .754, .596, .17, .165);
  for (let i = -1; i <= 1; i++) shell(root, i ? alloy : paint, 0, -.551 + i * .107, -.632, .407, .042, .02, .02);

  for (let i = -1; i <= 1; i++) {
    const vent = shell(root, ink, i * .079, -.829, .516, .035, .074, .017, .016);
    vent.rotation.set(-.53, 0, -.38);
  }

  const sides = [-1, 1].map(side => {
    const ear = place(head, new Group(), side * 1.022, -.055, -.013);
    ear.rotation.z = -side * Math.PI / 2;
    disc(ear, seal, 0, .386, .175);
    disc(ear, paint, .107, .366, .069);
    disc(ear, ink, .167, .295, .077, .358);
    disc(ear, alloy, .208, .245, .02);
    disc(ear, enamel, .232, .197, .039, .243);
    for (let i = -1; i <= 1; i++) {
      shell(ear, ink, 0, .254, i * .071, .153, .014, .032, .007).rotation.y = .4;
    }
    const eye = piece(face, new CapsuleGeometry(.078, .155, 12, 24), led, side * .35, .063, 0);
    eye.scale.z = .19;
    const happy = arc(face, led, side * .35, .019, .103, .23, .028);
    for (let i = 0; i < 2; i++) {
      const tick = piece(head, new CapsuleGeometry(.013, .061, 6, 10), paint, side * (.499 + i * .061), -.105, .873);
      tick.rotation.z = -.46;
    }

    const shoulder = place(root, new Group(), side * .626, -.406, 0);
    piece(shoulder, new SphereGeometry(.17, 24, 16), seal, 0, 0, 0);
    shell(shoulder, enamel, 0, -.207, 0, .349, .443, .39, .167);
    disc(shoulder, paint, -.375, .159, .081);
    const elbow = place(shoulder, new Group(), 0, -.48, 0);
    piece(elbow, new SphereGeometry(.135, 24, 16), ink, 0, 0, 0);
    shell(elbow, enamel, 0, -.216, 0, .321, .355, .346, .133);
    disc(elbow, ink, -.368, .143, .063);
    const hand = place(elbow, new Group(), 0, -.417, 0);
    shell(hand, ink, 0, -.071, 0, .305, .191, .178, .079);
    shell(hand, alloy, 0, -.064, .067, .252, .124, .075, .051);
    for (let i = -1; i <= 1; i++) {
      const finger = shell(hand, enamel, i * .105, i === 0 ? -.229 : -.21, 0, .093, .169, .142, .045);
      finger.rotation.z = i * .08;
      shell(finger, ink, 0, -.057, 0, .095, .079, .148, .039);
    }
    shell(hand, enamel, -side * .162, -.123, .041, .1, .174, .127, .05).rotation.z = -side * .57;
    const palm = new Quaternion().setFromEuler(new Euler(0, -side * Math.PI / 2, Math.PI));
    return { side, shoulder, elbow, hand, palm, eye, happy };
  });

  const wrist = new Quaternion();
  const wristAxis = new Vector3(0, 0, 1);
  // Blend joint targets so a new gesture can interrupt the current one mid-motion.
  function pose(gesture: Gesture, time: number, elapsed: number, dx: number, dy: number, dt: number, talking = false) {
    const follow = (value: number, target: number) => MathUtils.damp(value, target, 14, dt);
    const phase = elapsed * Math.PI;
    const wave = gesture === "wave";
    const listen = gesture === "listen";
    const speak = gesture === "speak";
    const voice = talking || speak;
    const bow = gesture === "bow" ? Math.sin(Math.min(1, elapsed / 2.15) * Math.PI) ** 2 : 0;
    const clap = gesture === "clap";
    const think = gesture === "think";
    const cheer = gesture === "cheer";
    const nod = gesture === "nod" ? .145 - .231 * Math.cos(phase * 2.5) : 0;
    const shake = gesture === "shake" ? .439 * Math.sin(phase * 2.6) : 0;
    const breath = Math.sin(time * 2.15);
    root.position.y = follow(root.position.y, .041 * breath + (cheer ? .135 - .111 * Math.cos(phase * 2.8) : 0));
    root.rotation.x = follow(root.rotation.x, .41 * bow);
    root.rotation.z = follow(root.rotation.z, wave ? .085 : listen ? -.07 : .016 * breath);
    neck.rotation.x = follow(neck.rotation.x, -.073 + dy * .145 + nod + .37 * bow + (think ? -.158 : speak ? .059 * Math.sin(phase * 3) : 0));
    neck.rotation.y = follow(neck.rotation.y, dx * .38 + shake + (listen ? -.29 : think ? .23 : .04 * Math.sin(time * 1.3)));
    neck.rotation.z = follow(neck.rotation.z, listen ? -.19 : think ? .139 : wave ? .08 : -.018);
    antenna.rotation.z = -.39 + .047 * breath + (listen ? .284 : 0);
    smile.visible = !voice && !think;
    bars.forEach((bar, i) => {
      bar.visible = voice || (think && i % 2 === 0);
      bar.scale.y = think && !voice ? .313 : .537 + (3 - Math.abs(i - 2)) * .493 * Math.abs(Math.sin(15 * elapsed + i));
      bar.position.y = -.149 + (think && !voice ? .043 * Math.sin(6 * elapsed - i) : 0);
    });
    for (const { side, shoulder, elbow, hand, palm, eye, happy } of sides) {
      const raised = cheer || (wave && side === 1);
      const ponder = think && side === -1;
      const point = speak && side === 1;
      const sweep = wave ? .41 * Math.sin(phase * 3.3) : .148 * Math.sin(phase * 2.8);
      // Move elbows forward first. The palms meet in front of the chest.
      const clapAngle = .04 + .407 * Math.cos(phase * 4);
      shoulder.rotation.x = follow(shoulder.rotation.x, clap ? -1.45 : ponder ? -1.29 : .22 * bow);
      shoulder.rotation.z = follow(shoulder.rotation.z, side * (raised ? 1.28 : clap ? -.45 : ponder ? .16 : point ? .65 : .465 + .052 * breath));
      elbow.rotation.z = follow(elbow.rotation.z, side * (raised ? 1.09 + sweep : clap ? -clapAngle : ponder ? -.548 : point ? .14 : -.357));
      elbow.rotation.x = follow(elbow.rotation.x, raised ? -.173 : clap ? -.18 : ponder ? -1.38 : point ? -1.58 + .22 * Math.sin(phase * 2) : -.321);
      if (clap) {
        // Keep both palms facing inward as the forearms swing.
        wrist.copy(shoulder.quaternion).multiply(elbow.quaternion).invert().multiply(palm);
      } else {
        wrist.setFromAxisAngle(wristAxis, raised ? side * sweep * .65 : 0);
      }
      hand.quaternion.slerp(wrist, follow(0, 1));
      const blink = Math.max(0, 1 - Math.abs(time % 3.7 - 3.48) * 10);
      eye.scale.y = (think ? .66 : listen ? 1.11 : 1) * (1 - .917 * blink);
      eye.position.y = .063 + (think ? .062 : 0);
      eye.visible = !cheer && !clap;
      happy.visible = cheer || clap;
    }
  }
  return { root, pose };
}
