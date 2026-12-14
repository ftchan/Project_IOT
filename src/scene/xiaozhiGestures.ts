// Seconds. Continuous states follow recognition or playback until the next event.
export const gestureDuration = {
  idle: Infinity, wave: 2.45, nod: 1.7, shake: 1.7, bow: 2.3,
  listen: Infinity, think: Infinity, speak: Infinity, clap: 2.6, cheer: 2.5,
};
export type Gesture = keyof typeof gestureDuration;
export type TimedGesture = Exclude<Gesture, "idle" | "listen" | "think" | "speak">;
export const gestureLabel: Record<Gesture, string> = {
  idle: "待机", wave: "挥手", nod: "点头", shake: "摇头", bow: "鞠躬",
  listen: "聆听", think: "思考", speak: "播报", clap: "鼓掌", cheer: "庆祝",
};
