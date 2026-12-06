type RapidTokenKind = "keyword" | "instruction" | "type" | "value" | "string" | "comment" | "operator";

const keywords = new Set((
  "ALIAS AND BACKWARD CASE CONNECT CONST DEFAULT DIV DO ELSE ELSEIF ENDFOR ENDFUNC ENDIF ENDMODULE ENDPROC " +
  "ENDRECORD ENDTEST ENDTRAP ENDWHILE ERROR EXIT FOR FROM FUNC GOTO IF INOUT LOCAL MOD MODULE NOSTEPIN NOT " +
  "NOVIEW OR PERS PROC RAISE READONLY RECORD RETRY RETURN STEP SYSMODULE TEST THEN TO TRAP TRYNEXT UNDO VAR VIEWONLY WHILE WITH XOR"
).split(" "));

const instructions = new Set((
  "ACCSET ADD CALLBYVAR CLEAR CLKRESET CLKSTART CLKSTOP CONFJ CONFL DECR INCR IDELETE ISIGNALDI ISIGNALDO ITIMER " +
  "MOVEABSJ MOVEC MOVEJ MOVEJDO MOVEL MOVELDO OFFS ORIENTZYX PULSEDO RESET " +
  "SET SETAO SETDO SETGO STOP STOPMOVE STARTMOVE TPREADNUM TPWRITE VELSET WAITAI WAITDI WAITDO " +
  "WAITGI WAITGO WAITSYNCTASK WAITTIME WAITUNTIL"
).split(" "));

const types = new Set((
  "BOOL BUTTONDATA CLOCK DNUM ERRNUM IDENTNO INTNUM IODEV JOINTTARGET LOADDATA MOTIONDATA NUM ORIENT POSE POS " +
  "ROBTARGET SIGNALAI SIGNALAO SIGNALDI SIGNALDO SIGNALGI SIGNALGO SPEEDDATA STRING SWITCH TASKID TOOLDATA TRIGGDATA WOBJDATA ZONEDATA"
).split(" "));

const tokens =
  /(?<comment>![^\r\n]*)|(?<string>"(?:[^"\r\n]|"")*(?:"|$))|(?<number>0x[\da-f]+|0o[0-7]+|0b[01]+|(?:0d\d+|\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)|(?<option>\\\p{L}[\p{L}\d_]*)|(?<identifier>\p{L}[\p{L}\d_]*)|(?<operator>:=|<=|>=|<>|[<>=+*/-])/giu;

function tokenKind({ groups, 0: text }: RegExpMatchArray): RapidTokenKind | undefined {
  if (groups?.comment) return "comment";
  if (groups?.string) return "string";
  if (groups?.number) return "value";
  if (groups?.operator) return "operator";
  if (groups?.option) return "type";
  const name = text.toUpperCase();
  if (keywords.has(name)) return "keyword";
  if (instructions.has(name)) return "instruction";
  if (types.has(name)) return "type";
  if (/^(?:TRUE|FALSE|FINE|[VZ]\d+)$/.test(name)) return "value";
}

export function tokenizeRapid(line: string) {
  const spans: Array<{ start: number; text: string; kind?: RapidTokenKind }> = [];
  let start = 0;
  for (const match of line.matchAll(tokens)) {
    const kind = tokenKind(match);
    if (!kind || match.index === undefined) continue;
    if (match.index > start) spans.push({ start, text: line.slice(start, match.index) });
    spans.push({ start: match.index, text: match[0], kind });
    start = match.index + match[0].length;
  }
  if (start < line.length) spans.push({ start, text: line.slice(start) });
  return spans;
}
