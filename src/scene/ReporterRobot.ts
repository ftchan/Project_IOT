import {
  Euler, Group, MathUtils, MeshBasicMaterial, MeshStandardMaterial, Quaternion, SphereGeometry, TorusGeometry,
  type Material, type Object3D,
} from "three";
import { arc, disc, piece, place, shell } from "./robotParts";
import type { Gesture } from "./xiaozhiGestures";

function oval(parent: Object3D, material: Material, x: number, y: number, z: number,
  rx: number, ry: number, rz: number) {
  const shape = rx >= 1 ? new SphereGeometry(1, 144, 104) : new SphereGeometry(1, 48, 32);
  const mesh = piece(parent, shape, material, x, y, z);
  mesh.scale.set(rx, ry, rz);
  return mesh;
}

export function createReporterRobot() {
  const finish = (color: number, roughness: number, metalness = .1) =>
    new MeshStandardMaterial({ color, roughness, metalness });
  const porcelain = finish(0xf1f7ff, .27);
  const ocean = finish(0x0970a7, .24, .36);
  const joint = finish(0x102b42, .38, .52);
  const chrome = finish(0xa5c9dd, .24, .8);
  const tangerine = finish(0xff692b, .32);
  const glass = finish(0x031327, .23, .52);
  glass.envMapIntensity = .34;
  const light = new MeshBasicMaterial({ color: 0x66faff, toneMapped: false });
  const blush = new MeshBasicMaterial({ color: 0xff9269, toneMapped: false });
  const root = new Group();
  const head = place(root, new Group(), 0, .5, 0);

  // Oval pressure shell with a continuous visor and inset ear hinges.
  oval(head, porcelain, 0, 0, 0, 1.14, .843, .854);
  oval(head, ocean, 0, -.035, .29, 1.077, .748, .615);
  oval(head, chrome, 0, -.04, .361, 1.036, .7, .568);
  oval(head, glass, 0, -.04, .398, 1.006, .673, .555);
  const face = place(head, new Group(), 0, -.06, .962);
  const smile = arc(face, light, 0, -.09, .124, -.154, .024);
  const mouth = oval(face, light, 0, -.13, 0, .083, .05, .012);

  // Short jacket, collar and a five-segment audio meter.
  disc(root, joint, -.317, .31, .24);
  oval(root, ocean, 0, -.81, -.02, .61, .624, .51);
  oval(root, porcelain, 0, -.84, .085, .565, .566, .492);
  const collar = piece(root, new TorusGeometry(.423, .089, 16, 64), tangerine, 0, -.388, 0);
  collar.rotation.x = Math.PI / 2;
  shell(root, joint, 0, -.806, .56, .58, .324, .11, .155);
  const bars = Array.from({ length: 5 }, (_, index) =>
    shell(root, light, (index - 2) * .077, -.806, .618, .038, .119, .018, .018));
  for (let i = -1; i <= 1; i++) {
    shell(root, joint, 0, -.82 + i * .099, -.525, .45, .04, .027, .017);
  }

  const sides = [-1, 1].map(side => {
    const hinge = place(head, new Group(), side * .545, .632, -.042);
    oval(hinge, joint, 0, 0, 0, .165, .169, .146);
    shell(hinge, ocean, 0, .423, 0, .377, .89, .278, .183);
    shell(hinge, porcelain, 0, .484, .006, .386, .804, .292, .19);
    shell(hinge, tangerine, 0, .501, .144, .179, .558, .042, .089);
    shell(hinge, joint, 0, .32, .164, .099, .038, .012, .016);
    const pod = place(head, new Group(), side * 1.045, -.07, -.02);
    pod.rotation.z = -side * Math.PI / 2;
    disc(pod, joint, .041, .302, .144);
    disc(pod, chrome, .122, .275, .04);
    disc(pod, ocean, .176, .244, .082, .279);
    disc(pod, light, .219, .151, .012);
    disc(pod, ocean, .233, .112, .024);

    // Place each eye tangent to the curved glass, leaving room to blink.
    const eye = place(head, new Group(), side * .392, .045, .908);
    eye.rotation.y = side * .237;
    const iris = oval(eye, light, 0, 0, 0, .094, .167, .023);
    const happy = arc(eye, light, 0, -.028, .118, .236, .03);
    const cheek = oval(head, blush, side * .554, -.18, .85, .099, .037, .015);
    cheek.rotation.y = side * .381;

    const arm = place(root, new Group(), side * .543, -.659, -.004);
    oval(arm, joint, 0, 0, 0, .167, .171, .176);
    shell(arm, ocean, 0, -.145, 0, .314, .364, .331, .15);
    const elbow = place(arm, new Group(), 0, -.345, 0);
    disc(elbow, chrome, -.01, .127, .134);
    shell(elbow, porcelain, 0, -.215, 0, .349, .43, .39, .17);
    disc(elbow, tangerine, -.373, .151, .062);
    const palm = place(elbow, new Group(), 0, -.435, 0);
    oval(palm, joint, 0, -.079, 0, .157, .147, .125);
    for (let i = -1; i <= 1; i++) {
      shell(palm, joint, i * .095, i ? -.178 : -.197, 0, .086, .17, .154, .042);
    }
    oval(palm, joint, -side * .147, -.082, .04, .065, .105, .079).rotation.z = -.52 * side;
    const leg = place(root, new Group(), side * .3, -1.262, 0);
    disc(leg, joint, -.099, .152, .278);
    shell(leg, porcelain, 0, -.329, .048, .467, .445, .609, .21);
    shell(leg, ocean, 0, -.467, .086, .498, .237, .661, .115);
    shell(leg, joint, 0, -.569, .086, .439, .083, .582, .041);
    shell(leg, light, 0, -.486, .418, .195, .033, .012, .015);
    const inward = new Quaternion().setFromEuler(new Euler(0, -side * Math.PI / 2, Math.PI));
    return { side, hinge, iris, happy, arm, elbow, palm, inward, leg };
  });

  const wrist = new Quaternion();
  function pose(gesture: Gesture, time: number, elapsed: number, dx: number, dy: number, dt: number, talking = false) {
    const follow = (value: number, target: number) => MathUtils.damp(value, target, 11, dt);
    const breath = Math.sin(time * 2.24);
    const phase = elapsed * Math.PI;
    const wave = gesture === "wave";
    const listen = gesture === "listen";
    const think = gesture === "think";
    const voice = talking || gesture === "speak";
    const clap = gesture === "clap";
    const cheer = gesture === "cheer";
    const bow = gesture === "bow" ? Math.sin(Math.min(1, elapsed / 2.15) * Math.PI) ** 2 : 0;
    const nod = gesture === "nod" ? .16 - .255 * Math.cos(phase * 2.5) : 0;
    const shake = gesture === "shake" ? .51 * Math.sin(phase * 2.6) : 0;
    const beat = voice ? Math.abs(Math.sin(time * 12) * Math.cos(time * 5)) : 0;
    const jump = cheer ? .113 * (1 - Math.cos(phase * 2.8)) : 0;
    const hover = .062 + .102 * breath;
    root.rotation.x = follow(root.rotation.x, .45 * bow);
    root.rotation.z = follow(root.rotation.z, wave ? .077 : listen ? -.062 : Math.sin(time * 1.2) * .035);
    root.position.y = follow(root.position.y, hover + jump + 1.262 * (Math.cos(root.rotation.x) - 1));
    root.position.z = 1.262 * Math.sin(root.rotation.x);
    const pitch = think ? -.19 : voice ? Math.sin(time * 5) * .05 : 0;
    const yaw = listen ? -.26 : think ? .29 : Math.sin(time * 1.31) * .105;
    head.rotation.x = follow(head.rotation.x, -.096 + .179 * dy + pitch + nod + .34 * bow);
    head.rotation.y = follow(head.rotation.y, dx * .41 + yaw + shake);
    head.rotation.z = follow(head.rotation.z, wave ? .12 : listen ? -.22 : think ? .17 : -.04 + .035 * breath);
    smile.visible = !voice;
    mouth.visible = voice;
    mouth.scale.y = .032 + .082 * beat;
    bars.forEach((bar, index) => {
      const height = 3 - Math.abs(index - 2);
      bar.scale.y = voice ? .35 + height * .51 * Math.abs(Math.sin(time * 12 + index))
        : think ? .3 + .8 * Math.max(0, Math.cos(time * 5 - index)) : height * .39;
    });
    for (const { side, hinge, iris, happy, arm, elbow, palm, inward, leg } of sides) {
      const raised = cheer || (wave && side === 1);
      const ponder = think && side === -1;
      const sweep = cheer ? .16 * Math.sin(phase * 2.8) : .45 * Math.sin(elapsed * 10);
      const spread = listen ? .1 : think ? .54 : raised ? .63 : .353;
      hinge.rotation.z = follow(hinge.rotation.z, -side * (spread + side * .084 + .11 * breath));
      happy.visible = wave || clap || cheer;
      iris.visible = !happy.visible;
      const blink = Math.max(0, 1 - Math.abs(time % 3.73 - 3.49) * 9);
      iris.scale.y = (think ? .108 : listen ? .195 : .167) * (1 - .921 * blink);
      arm.rotation.z = follow(arm.rotation.z, side * (raised ? 1.43 : clap ? -.16 : ponder ? .09 : .5 + .08 * breath));
      arm.rotation.x = follow(arm.rotation.x, raised ? -.29 : clap ? -Math.PI / 2 : ponder ? -1.52 : -.115 + bow * .43);
      const bend = voice ? -.87 + .19 * Math.sin(time * 4 + side) : -.238;
      elbow.rotation.x = follow(elbow.rotation.x, raised ? -.55 : clap ? -.08 : ponder ? -.89 : bend);
      const swing = raised ? 1.031 + sweep : clap ? -.462 - .346 * Math.cos(phase * 4) : ponder ? -.675 : -.32;
      elbow.rotation.z = MathUtils.damp(elbow.rotation.z, side * swing, clap ? 40 : 11, dt);
      if (clap) wrist.copy(arm.quaternion).multiply(elbow.quaternion).invert().multiply(inward);
      else wrist.identity();
      palm.quaternion.slerp(wrist, follow(0, 1));
      leg.rotation.x = -.15 + side * Math.sin(time * 2.24 + .46) * .142 - root.rotation.x;
      leg.rotation.z = side * .107;
    }
  }
  return { root, pose };
}
