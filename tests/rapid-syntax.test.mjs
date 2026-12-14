import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";

test("RAPID highlighting preserves source and keeps comment and string contents intact", async t => {
  const vite = await createServer({
    configFile: false,
    cacheDir: "node_modules/.vite-rapid-syntax-test",
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { tokenizeRapid } = await vite.ssrLoadModule("/src/sim/rapidSyntax.ts");

  function check(line, expected) {
    const tokens = tokenizeRapid(line);
    assert.equal(tokens.map(token => token.text).join(""), line);
    assert.deepEqual(tokens.filter(token => token.kind).map(token => [token.kind, token.text]), expected);
  }

  check('  tpWrite "MoveL! ""ready"""; ! SetDO x, 1;', [
    ["instruction", "tpWrite"], ["string", '"MoveL! ""ready"""'], ["comment", "! SetDO x, 1;"],
  ]);
  check(String.raw`    MoveL pMoveL2, v100, fine, tool0\WObj:=wobj0;`, [
    ["instruction", "MoveL"], ["value", "v100"], ["value", "fine"], ["type", "\\WObj"], ["operator", ":="],
  ]);
  check("LOCAL PERS num réglage2 := .25E-2 + 0xFA + 0b101;", [
    ["keyword", "LOCAL"], ["keyword", "PERS"], ["type", "num"], ["operator", ":="],
    ["value", ".25E-2"], ["operator", "+"], ["value", "0xFA"], ["operator", "+"], ["value", "0b101"],
  ]);
  check("IF sensor_1 AND TRUE THEN", [
    ["keyword", "IF"], ["keyword", "AND"], ["value", "TRUE"], ["keyword", "THEN"],
  ]);
});
