import type { AssembleError, BaseReg, DataDeclaration, IndexReg, Instruction, Mnemonic, Operand, RegName, RepPrefix } from './types'

const REGISTERS: RegName[] = [
  'AX', 'BX', 'CX', 'DX', 'SI', 'DI', 'BP', 'SP', 'DS', 'ES', 'SS', 'CS',
  'AL', 'AH', 'BL', 'BH', 'CL', 'CH', 'DL', 'DH',
]

const BASE_REGS: BaseReg[] = ['BX', 'BP']
const INDEX_REGS: IndexReg[] = ['SI', 'DI']

const MNEMONICS: Mnemonic[] = [
  'MOV', 'ADD', 'SUB', 'INC', 'DEC', 'CMP',
  'MUL', 'DIV', 'AND', 'OR', 'XOR', 'NOT', 'SHL', 'SHR',
  'XCHG', 'NEG', 'TEST', 'LEA',
  'JMP', 'JE', 'JNE', 'JG', 'JL', 'JGE', 'JLE', 'JA', 'JAE', 'JB', 'JBE', 'JCXZ',
  'JS', 'JNS', 'JO', 'JNO', 'JP', 'JNP',
  'LOOP', 'LOOPE', 'LOOPNE', 'PUSH', 'POP', 'CALL', 'RET', 'IN', 'OUT', 'INT', 'NOP', 'HLT',
  'MOVSB', 'STOSB', 'LODSB', 'CMPSB', 'SCASB', 'CLD', 'STD',
  'MOVSW', 'STOSW', 'LODSW', 'CMPSW', 'SCASW',
  'ADC', 'SBB', 'ROL', 'ROR', 'RCL', 'RCR', 'IMUL', 'IDIV',
  'CBW', 'CWD', 'STC', 'CLC', 'CMC', 'STI', 'CLI',
  'PUSHF', 'POPF', 'LAHF', 'SAHF', 'XLATB',
  'AAA', 'AAS', 'AAM', 'AAD', 'DAA', 'DAS',
]

const STRING_MNEMONICS = new Set<Mnemonic>([
  'MOVSB', 'STOSB', 'LODSB', 'CMPSB', 'SCASB',
  'MOVSW', 'STOSW', 'LODSW', 'CMPSW', 'SCASW',
])

const JUMP_MNEMONICS = new Set<Mnemonic>([
  'JMP', 'JE', 'JNE', 'JG', 'JL', 'JGE', 'JLE', 'JA', 'JAE', 'JB', 'JBE', 'JCXZ',
  'JS', 'JNS', 'JO', 'JNO', 'JP', 'JNP',
  'LOOP', 'LOOPE', 'LOOPNE', 'CALL',
])

const REG8_SET = new Set<RegName>(['AL', 'AH', 'BL', 'BH', 'CL', 'CH', 'DL', 'DH'])

// Instructions that the reference ("When there are two operands, both operands must have the
// same size (except shift and rotate instructions)") requires matching-size operands for.
const SAME_SIZE_MNEMONICS = new Set<Mnemonic>(['MOV', 'ADD', 'SUB', 'CMP', 'AND', 'OR', 'XOR', 'TEST', 'XCHG', 'ADC', 'SBB'])

// Single-operand instructions whose only operand, if it's a bracketed memory reference with no
// data label and no explicit BYTE/WORD PTR, has no way to know its size.
const SINGLE_SIZED_OPERAND_MNEMONICS = new Set<Mnemonic>(['INC', 'DEC', 'NOT', 'NEG', 'MUL', 'DIV', 'PUSH', 'POP', 'IMUL', 'IDIV'])

// Shift/rotate family: the reference's "both operands must have the same size" exception, and --
// when the count is a register rather than an immediate -- it must specifically be CL.
const SHIFT_ROTATE_MNEMONICS = new Set<Mnemonic>(['SHL', 'SHR', 'ROL', 'ROR', 'RCL', 'RCR'])

const REP_PREFIXES: Record<string, RepPrefix> = {
  REP: 'REP', REPE: 'REPE', REPZ: 'REPE', REPNE: 'REPNE', REPNZ: 'REPNE',
}

// Common Intel-syntax synonyms for jumps this simulator already implements
// under their other name — same opcode/flag test, just named after a
// different flag (zero vs. "equal", carry vs. "below"). Resolved to the
// canonical mnemonic before anything else sees it, so the rest of the
// pipeline (execution, cycle costing, profiler) only ever deals with one name.
const MNEMONIC_ALIASES: Partial<Record<string, Mnemonic>> = {
  JZ: 'JE', JNZ: 'JNE', JC: 'JB', JNC: 'JAE',
  JPE: 'JP', JPO: 'JNP',
  LOOPZ: 'LOOPE', LOOPNZ: 'LOOPNE',
  // SAL is the same opcode as SHL on real hardware -- the reference lists it
  // as a separate mnemonic, but there's nothing for it to do differently.
  SAL: 'SHL',
}

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
// ES:[BX], WORD PTR DS:[BP+2], [SS:BP]: a segment register and a colon before the address.
const SEGMENT_OVERRIDE_RE = /^(?:(?:BYTE|WORD)\s+PTR\s+)?\[?\s*(?:CS|DS|ES|SS)\s*:/i

function isRegister(token: string): token is RegName {
  return (REGISTERS as string[]).includes(token.toUpperCase())
}

function parseImmediate(token: string): number | null {
  const t = token.trim()
  if (/^[0-9][0-9a-f]*h$/i.test(t)) return parseInt(t.slice(0, -1), 16)
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t, 16)
  if (/^[01]+b$/i.test(t)) return parseInt(t.slice(0, -1), 2)
  if (/^[0-7]+[oq]$/i.test(t)) return parseInt(t.slice(0, -1), 8)
  if (/^-?[0-9]+$/.test(t)) return parseInt(t, 10)
  if (/^'.'$/.test(t)) return t.charCodeAt(1)
  // MASM's built-in "segment address of the data group" symbol. This
  // simulator has no segmentation, so there's no real value to give it —
  // it resolves to 0, matching how loading DS with it is also a no-op here.
  if (/^@data$/i.test(t)) return 0
  return null
}

// Edit (Levenshtein) distance between two strings; used for typo suggestions.
function levenshtein(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = 0; i <= a.length; i++) dp[i][0] = i
  for (let j = 0; j <= b.length; j++) dp[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1])
    }
  }
  return dp[a.length][b.length]
}

function suggestMnemonic(token: string): string | null {
  let best: string | null = null
  let bestDist = Infinity
  for (const m of MNEMONICS) {
    const d = levenshtein(token.toUpperCase(), m)
    if (d < bestDist) {
      bestDist = d
      best = m
    }
  }
  return best !== null && bestDist > 0 && bestDist <= 2 ? best : null
}

type MemParts = { base?: BaseReg; index?: IndexReg; label?: string; disp: number }

function parseMemOperand(inner: string): MemParts | null {
  const body = inner.replace(/\s+/g, '')
  if (body.length === 0) return null

  const tokens = body.replace(/-/g, '+-').split('+').filter((t) => t.length > 0)
  if (tokens.length === 0) return null

  let base: BaseReg | undefined
  let index: IndexReg | undefined
  let label: string | undefined
  let disp = 0

  for (const rawTok of tokens) {
    const negative = rawTok.startsWith('-')
    const tok = negative ? rawTok.slice(1) : rawTok
    if (tok.length === 0) return null
    const upper = tok.toUpperCase()

    if ((BASE_REGS as string[]).includes(upper)) {
      if (negative || base) return null
      base = upper as BaseReg
      continue
    }
    if ((INDEX_REGS as string[]).includes(upper)) {
      if (negative || index) return null
      index = upper as IndexReg
      continue
    }
    const imm = parseImmediate(tok)
    if (imm !== null) {
      disp += negative ? -imm : imm
      continue
    }
    if (IDENTIFIER_RE.test(tok)) {
      if (negative || label) return null
      label = tok
      continue
    }
    return null
  }

  return { base, index, label, disp }
}

function parseOperand(token: string): Operand {
  let t = token.trim()

  // MASM's OFFSET keyword explicitly asks for a label's address -- which is
  // already what a bare label operand means in this simulator (see the
  // 'label' operand kind below), so it's simply stripped and ignored.
  // "OFFSET name + k" is a constant address too (the k-th byte past name).
  const offsetMatch = t.match(/^OFFSET\s+(.+)$/i)
  if (offsetMatch) {
    t = offsetMatch[1].trim()
    if (IDENTIFIER_RE.test(t) && !isRegister(t)) return { kind: 'label', name: t, offset: true }
    const sumMatch = t.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*([+-])\s*(\S+)$/)
    const k = sumMatch ? parseImmediate(sumMatch[3]) : null
    if (sumMatch && k !== null) {
      return { kind: 'label', name: sumMatch[1], offset: true, disp: sumMatch[2] === '-' ? -k : k }
    }
  }

  let size: 'byte' | 'word' | undefined
  const sizeMatch = t.match(/^(BYTE|WORD)\s+PTR\s+(.*)$/i)
  if (sizeMatch) {
    size = sizeMatch[1].toUpperCase() === 'BYTE' ? 'byte' : 'word'
    t = sizeMatch[2].trim()
  }

  if (t.startsWith('[') && t.endsWith(']')) {
    const mem = parseMemOperand(t.slice(1, -1))
    if (mem) return { kind: 'mem', base: mem.base, index: mem.index, label: mem.label, disp: mem.disp, size }
    return { kind: 'label', name: token.trim() }
  }
  // MASM/TASM's alternate array-indexing notation -- "label[reg]" (and
  // "label[reg+disp]") means the same thing as "[label+reg]"; both put an
  // element's address by adding the index register to the label's address.
  const suffixMatch = t.match(/^([A-Za-z_][A-Za-z0-9_]*)\[(.+)\]$/)
  if (suffixMatch) {
    const mem = parseMemOperand(`${suffixMatch[1]}+${suffixMatch[2]}`)
    if (mem) return { kind: 'mem', base: mem.base, index: mem.index, label: mem.label, disp: mem.disp, size }
    return { kind: 'label', name: token.trim() }
  }
  if (size) return { kind: 'label', name: token.trim() }

  if (isRegister(t)) return { kind: 'reg', name: t.toUpperCase() as RegName }
  const imm = parseImmediate(t)
  if (imm !== null) return { kind: 'imm', value: imm }
  return { kind: 'label', name: t }
}

interface TextAt {
  text: string
  /** 0-indexed position of `text` within the source line. */
  offset: number
}

// Splits comma-separated operands, tracking each one's position in the line.
function splitWithOffsets(text: string, baseOffset: number): TextAt[] {
  const result: TextAt[] = []
  let cursor = 0
  for (const part of text.split(',')) {
    const leadWs = part.length - part.trimStart().length
    result.push({ text: part.trim(), offset: baseOffset + cursor + leadWs })
    cursor += part.length + 1
  }
  return result
}

// Splits DB/DW items, ignoring commas inside quotes and inside DUP(...) parentheses, and
// preserving their positions.
function splitTopLevelWithOffsets(text: string, baseOffset: number): TextAt[] {
  const rawParts: TextAt[] = []
  let cur = ''
  let start = 0
  let quote: string | null = null
  let depth = 0
  for (let idx = 0; idx < text.length; idx++) {
    const ch = text[idx]
    if (quote) {
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '(') depth++
    if (ch === ')' && depth > 0) depth--
    if (ch === ',' && depth === 0) {
      rawParts.push({ text: cur, offset: start })
      cur = ''
      start = idx + 1
      continue
    }
    cur += ch
  }
  rawParts.push({ text: cur, offset: start })

  const result: TextAt[] = []
  for (const part of rawParts) {
    const leadWs = part.text.length - part.text.trimStart().length
    const trimmed = part.text.trim()
    if (trimmed.length > 0) result.push({ text: trimmed, offset: baseOffset + part.offset + leadWs })
  }
  return result
}

// Upper bound on what one DUP may reserve, so a typo like "60000 dup(?)" fails clearly instead
// of running past the end of memory.
const MAX_DUP_BYTES = 0x8000

// "n DUP(v, ...)": n copies of the inner items (which may themselves use DUP). Returns undefined
// when the item isn't a DUP at all, null when it is one but is invalid (error already pushed).
function parseDupItem(
  item: string,
  offset: number,
  lineNo: number,
  errors: AssembleError[],
  directive: 'DB' | 'DW',
  parseInner: (text: string, lineNo: number, baseOffset: number, errors: AssembleError[]) => number[] | null,
): number[] | null | undefined {
  const dupMatch = item.match(/^(\S+)\s+DUP\s*\((.*)\)$/i)
  if (!dupMatch) return undefined
  const count = parseImmediate(dupMatch[1])
  if (count === null || count < 1) {
    errors.push({ line: lineNo, message: `Invalid DUP count: "${dupMatch[1]}" (expected a positive number)`, column: offset + 1, length: dupMatch[1].length })
    return null
  }
  const inner = parseInner(dupMatch[2], lineNo, offset + item.indexOf('(') + 1, errors)
  if (inner === null) return null
  if (count * inner.length > MAX_DUP_BYTES) {
    errors.push({ line: lineNo, message: `${directive} ... DUP reserves too many bytes (${count * inner.length}; at most ${MAX_DUP_BYTES})`, column: offset + 1, length: item.length })
    return null
  }
  const bytes: number[] = []
  for (let n = 0; n < count; n++) bytes.push(...inner)
  return bytes
}

function parseDbItems(text: string, lineNo: number, baseOffset: number, errors: AssembleError[]): number[] | null {
  const items = splitTopLevelWithOffsets(text, baseOffset)
  if (items.length === 0) {
    errors.push({ line: lineNo, message: 'DB expects at least one value', column: baseOffset + 1 })
    return null
  }
  const bytes: number[] = []
  for (const { text: item, offset } of items) {
    const strMatch = item.match(/^'([^']*)'$|^"([^"]*)"$/)
    if (strMatch) {
      const s = strMatch[1] ?? strMatch[2]
      for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i) & 0xff)
      continue
    }
    if (item === '?') {
      bytes.push(0)
      continue
    }
    const dup = parseDupItem(item, offset, lineNo, errors, 'DB', parseDbItems)
    if (dup === null) return null
    if (dup) {
      bytes.push(...dup)
      continue
    }
    const imm = parseImmediate(item)
    if (imm === null || imm < -128 || imm > 255) {
      errors.push({ line: lineNo, message: `Invalid DB value: "${item}"`, column: offset + 1, length: item.length })
      return null
    }
    bytes.push(imm & 0xff)
  }
  return bytes
}

function parseDwItems(text: string, lineNo: number, baseOffset: number, errors: AssembleError[]): number[] | null {
  const items = splitTopLevelWithOffsets(text, baseOffset)
  if (items.length === 0) {
    errors.push({ line: lineNo, message: 'DW expects at least one value', column: baseOffset + 1 })
    return null
  }
  const bytes: number[] = []
  for (const { text: item, offset } of items) {
    if (item === '?') {
      bytes.push(0, 0)
      continue
    }
    const dup = parseDupItem(item, offset, lineNo, errors, 'DW', parseDwItems)
    if (dup === null) return null
    if (dup) {
      bytes.push(...dup)
      continue
    }
    const imm = parseImmediate(item)
    if (imm === null || imm < -32768 || imm > 65535) {
      errors.push({ line: lineNo, message: `Invalid DW value: "${item}"`, column: offset + 1, length: item.length })
      return null
    }
    const v = imm & 0xffff
    bytes.push(v & 0xff, (v >> 8) & 0xff)
  }
  return bytes
}

const OPERAND_SPECS: Partial<Record<Mnemonic, Array<Operand['kind'][]>>> = {
  MOV: [['reg', 'mem'], ['reg', 'imm', 'mem', 'label']],
  ADD: [['reg', 'mem'], ['reg', 'imm', 'mem']],
  SUB: [['reg', 'mem'], ['reg', 'imm', 'mem']],
  CMP: [['reg', 'mem'], ['reg', 'imm', 'mem']],
  INC: [['reg', 'mem']],
  DEC: [['reg', 'mem']],
  MUL: [['reg', 'mem']],
  DIV: [['reg', 'mem']],
  AND: [['reg', 'mem'], ['reg', 'imm', 'mem']],
  OR: [['reg', 'mem'], ['reg', 'imm', 'mem']],
  XOR: [['reg', 'mem'], ['reg', 'imm', 'mem']],
  NOT: [['reg', 'mem']],
  SHL: [['reg', 'mem'], ['reg', 'imm']],
  SHR: [['reg', 'mem'], ['reg', 'imm']],
  PUSH: [['reg', 'mem']],
  POP: [['reg', 'mem']],
  CALL: [['label']],
  RET: [],
  IN: [['reg'], ['reg', 'imm']],
  OUT: [['reg', 'imm'], ['reg']],
  XCHG: [['reg', 'mem'], ['reg', 'mem']],
  NEG: [['reg', 'mem']],
  TEST: [['reg', 'mem'], ['reg', 'imm', 'mem']],
  // LEA's source is always "the address of ..." -- either a bracketed memory
  // expression ([SI+4]) or a bare data label (STR1, which this simulator
  // already parses as its address rather than dereferencing it).
  LEA: [['reg'], ['mem', 'label']],
  JMP: [['label']],
  JE: [['label']],
  JNE: [['label']],
  JG: [['label']],
  JL: [['label']],
  JGE: [['label']],
  JLE: [['label']],
  JA: [['label']],
  JAE: [['label']],
  JB: [['label']],
  JBE: [['label']],
  JCXZ: [['label']],
  JS: [['label']],
  JNS: [['label']],
  JO: [['label']],
  JNO: [['label']],
  JP: [['label']],
  JNP: [['label']],
  LOOP: [['label']],
  LOOPE: [['label']],
  LOOPNE: [['label']],
  INT: [['imm']],
  NOP: [],
  HLT: [],
  MOVSB: [],
  STOSB: [],
  LODSB: [],
  CMPSB: [],
  SCASB: [],
  MOVSW: [],
  STOSW: [],
  LODSW: [],
  CMPSW: [],
  SCASW: [],
  CLD: [],
  STD: [],
  ADC: [['reg', 'mem'], ['reg', 'imm', 'mem']],
  SBB: [['reg', 'mem'], ['reg', 'imm', 'mem']],
  ROL: [['reg', 'mem'], ['reg', 'imm']],
  ROR: [['reg', 'mem'], ['reg', 'imm']],
  RCL: [['reg', 'mem'], ['reg', 'imm']],
  RCR: [['reg', 'mem'], ['reg', 'imm']],
  IMUL: [['reg', 'mem']],
  IDIV: [['reg', 'mem']],
  CBW: [],
  CWD: [],
  STC: [],
  CLC: [],
  CMC: [],
  STI: [],
  CLI: [],
  PUSHF: [],
  POPF: [],
  LAHF: [],
  SAHF: [],
  XLATB: [],
  AAA: [],
  AAS: [],
  AAM: [],
  AAD: [],
  DAA: [],
  DAS: [],
}

const OPERAND_KIND_LABEL: Record<Operand['kind'], string> = {
  reg: 'register',
  imm: 'number',
  label: 'label',
  mem: 'memory address',
}

function describeOperand(op: Operand): string {
  if (op.kind === 'reg') return op.name
  if (op.kind === 'label') {
    const prefix = op.offset ? 'OFFSET ' : ''
    const disp = op.disp ? (op.disp > 0 ? ` + ${op.disp}` : ` - ${-op.disp}`) : ''
    return prefix + op.name + disp
  }
  if (op.kind === 'imm') return String(op.value)
  const parts: string[] = []
  if (op.label) parts.push(op.label)
  if (op.base) parts.push(op.base)
  if (op.index) parts.push(op.index)
  let inner = parts.join('+')
  if (op.disp) inner += (op.disp > 0 ? '+' : '') + op.disp
  return `[${inner}]`
}

// The operand's size in bits, where known: a register by its own width, a memory operand by its
// explicit BYTE/WORD PTR override or (failing that) the width of the data label it references.
// Immediates and bare labels (MOV's "load this label's address" form) carry no size of their own.
function operandSizeHint(op: Operand, dataWidths: Map<string, 'byte' | 'word'>): 'byte' | 'word' | undefined {
  if (op.kind === 'reg') return REG8_SET.has(op.name) ? 'byte' : 'word'
  if (op.kind === 'mem') return op.size ?? (op.label ? dataWidths.get(op.label) : undefined)
  return undefined
}

function isAmbiguousMem(op: Operand | undefined): op is Operand & { kind: 'mem' } {
  return op?.kind === 'mem' && !op.size && !op.label
}

const SEGMENT_REGS = new Set(['CS', 'DS', 'ES', 'SS'])

function validateOperands(
  mnemonic: Mnemonic,
  opsText: string,
  ops: Operand[],
  opEntries: TextAt[],
  lineNo: number,
  mnemonicCol: number,
  mnemonicLen: number,
  errors: AssembleError[],
): boolean {
  const spec = OPERAND_SPECS[mnemonic] ?? []
  if (ops.length !== spec.length) {
    errors.push({
      line: lineNo,
      message: `${mnemonic} expects ${spec.length} operand(s), found ${ops.length}: "${opsText}"`,
      column: mnemonicCol,
      length: mnemonicLen,
    })
    return false
  }
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    const entry = opEntries[i]
    // Memory is flat here, so a segment prefix has nothing to select; say so
    // instead of "invalid syntax" (the Learn page shows where it would point).
    if (op.kind === 'label' && SEGMENT_OVERRIDE_RE.test(op.name)) {
      errors.push({
        line: lineNo,
        message:
          'Segment overrides like ES:[BX] are not simulated here: memory is flat. Use the Effective Address ' +
          'Calculator (Segments, Addressing Modes and Byte Order) to see where they point.',
        column: entry.offset + 1,
        length: entry.text.length,
      })
      return false
    }
    // OFFSET name is a constant, so it goes wherever a number may (ADD SI, OFFSET x); it is
    // resolved to one once every data label's address is known.
    const offsetAsImm = op.kind === 'label' && op.offset === true && spec[i].includes('imm')
    if (!spec[i].includes(op.kind) && !offsetAsImm) {
      const expected = spec[i].map((k) => OPERAND_KIND_LABEL[k]).join(' or ')
      errors.push({
        line: lineNo,
        message: `Operand ${i + 1} of ${mnemonic} is invalid: "${describeOperand(op)}" (expected ${expected})`,
        column: entry.offset + 1,
        length: entry.text.length,
      })
      return false
    }
    if (op.kind === 'label' && !IDENTIFIER_RE.test(op.name)) {
      errors.push({
        line: lineNo,
        message: `Invalid operand syntax: "${op.name}"`,
        column: entry.offset + 1,
        length: entry.text.length,
      })
      return false
    }
  }
  if (ops.length === 2 && ops[0].kind === 'mem' && ops[1].kind === 'mem') {
    errors.push({
      line: lineNo,
      message: `${mnemonic}: cannot use two memory operands at the same time`,
      column: mnemonicCol,
      length: mnemonicLen,
    })
    return false
  }
  // The 8086 has no encoding for either: CS only changes through far jumps
  // and calls, and a segment register is loaded from a general register or
  // memory, never from a number.
  if (mnemonic === 'MOV' && ops[0].kind === 'reg' && SEGMENT_REGS.has(ops[0].name)) {
    const message = ops[0].name === 'CS'
      ? 'MOV: CS cannot be a destination -- it only changes through jumps and calls'
      : ops[1].kind === 'imm'
        ? "MOV: a segment register can't be loaded with a number -- load a general register first (MOV AX, 5 / MOV DS, AX)"
        : null
    if (message) {
      errors.push({ line: lineNo, message, column: mnemonicCol, length: mnemonicLen })
      return false
    }
  }
  if (mnemonic === 'IN' || mnemonic === 'OUT') {
    const regIndex = mnemonic === 'IN' ? 0 : 1
    const portIndex = mnemonic === 'IN' ? 1 : 0
    const regOp = ops[regIndex]
    const portOp = ops[portIndex]
    if (regOp.kind !== 'reg' || (regOp.name !== 'AL' && regOp.name !== 'AX')) {
      const entry = opEntries[regIndex]
      errors.push({
        line: lineNo,
        message: `${mnemonic} can only be used with AL or AX`,
        column: entry.offset + 1,
        length: entry.text.length,
      })
      return false
    }
    if (portOp.kind === 'reg' && portOp.name !== 'DX') {
      const entry = opEntries[portIndex]
      errors.push({
        line: lineNo,
        message: `${mnemonic} port must be the DX register or a number from 0 to 255`,
        column: entry.offset + 1,
        length: entry.text.length,
      })
      return false
    }
    if (portOp.kind === 'imm' && (portOp.value < 0 || portOp.value > 255)) {
      const entry = opEntries[portIndex]
      errors.push({
        line: lineNo,
        message: `${mnemonic} port number must be between 0 and 255`,
        column: entry.offset + 1,
        length: entry.text.length,
      })
      return false
    }
  }
  return true
}

// One line the assembler proper sees after macros are expanded. Lines that came out of a macro
// keep the line number of the call, so errors, stepping and highlighting all land on the line
// the student wrote, and `macro` names the macro for error messages.
interface SourceLine {
  text: string
  line: number
  macro?: string
}

interface MacroDef {
  name: string
  params: string[]
  locals: string[]
  body: string[]
  line: number
}

// Guards against a macro that (directly or not) calls itself forever.
const MAX_MACRO_DEPTH = 16

function stripComment(text: string): string {
  const idx = text.indexOf(';')
  return idx >= 0 ? text.slice(0, idx) : text
}

function splitNames(text: string): string[] {
  return text.split(/[\s,]+/).filter((s) => s.length > 0)
}

// Macro arguments are comma-separated; commas inside quotes or MASM's <...> brackets don't split,
// and the brackets themselves are dropped (<1, 2> passes "1, 2" as one argument).
function splitMacroArgs(text: string): string[] {
  if (text.trim().length === 0) return []
  const args: string[] = []
  let cur = ''
  let quote: string | null = null
  let depth = 0
  for (const ch of text) {
    if (quote) {
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    if (ch === '<') depth++
    if (ch === '>' && depth > 0) depth--
    if (ch === ',' && depth === 0) {
      args.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  args.push(cur.trim())
  return args.map((a) => (/^<.*>$/.test(a) ? a.slice(1, -1) : a))
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * MASM-style macros: "NAME MACRO p1, p2" ... "ENDM" (TASM's "MACRO NAME p1, p2" too) is stored
 * and removed from the program; a line that is just the macro's name (and its arguments) is
 * replaced by the body with parameters substituted as whole words. LOCAL labels get a fresh name
 * on every expansion so a macro with a loop inside can be used more than once.
 */
function expandMacros(lines: string[], errors: AssembleError[]): SourceLine[] {
  const macros = new Map<string, MacroDef>()
  const rest: SourceLine[] = []
  let current: MacroDef | null = null

  const headerOf = (code: string): { name: string; params: string } | null => {
    const masm = code.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+MACRO\b\s*(.*)$/i)
    if (masm && masm[1].toUpperCase() !== 'MACRO') return { name: masm[1], params: masm[2] }
    const tasm = code.match(/^MACRO\s+([A-Za-z_][A-Za-z0-9_]*)\b\s*(.*)$/i)
    return tasm ? { name: tasm[1], params: tasm[2] } : null
  }

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1
    const raw = lines[i]
    const code = stripComment(raw).trim()
    const col = raw.length - raw.trimStart().length + 1
    const header = headerOf(code)
    if (current) {
      if (/^ENDM$/i.test(code)) {
        macros.set(current.name.toUpperCase(), current)
        current = null
      } else if (header) {
        errors.push({ line: lineNo, message: `A macro cannot be defined inside another macro ("${current.name}" has no ENDM yet)`, column: col, length: code.length })
      } else if (/^LOCAL\b/i.test(code)) {
        current.locals.push(...splitNames(code.slice(5)))
      } else {
        current.body.push(raw)
      }
      continue
    }
    if (header) {
      const params = splitNames(header.params)
      const bad = [header.name, ...params].find((n) => !IDENTIFIER_RE.test(n))
      const upper = header.name.toUpperCase()
      if (bad) {
        errors.push({ line: lineNo, message: `Invalid macro parameter name: "${bad}"`, column: col, length: code.length })
      } else if ((MNEMONICS as string[]).includes(upper) || upper in MNEMONIC_ALIASES || isRegister(upper)) {
        errors.push({ line: lineNo, message: `"${header.name}" is an instruction or register name and cannot be a macro name`, column: col, length: header.name.length })
      } else if (macros.has(upper)) {
        errors.push({ line: lineNo, message: `Macro already defined: ${header.name}`, column: col, length: header.name.length })
      }
      // Still collected after an error, so its body isn't assembled as ordinary code.
      current = { name: header.name, params, locals: [], body: [], line: lineNo }
      continue
    }
    if (/^ENDM$/i.test(code)) {
      errors.push({ line: lineNo, message: 'ENDM without a matching MACRO', column: col, length: code.length })
      continue
    }
    rest.push({ text: raw, line: lineNo })
  }
  if (current) {
    errors.push({ line: current.line, message: `Macro "${current.name}" is never closed (missing ENDM)` })
  }
  if (macros.size === 0) return rest

  // Fresh LOCAL names must not clash with any identifier the student wrote.
  const usedNames = new Set((lines.join('\n').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).map((w) => w.toUpperCase()))
  let uniqueCounter = 0
  const uniqueName = (base: string): string => {
    let name: string
    do name = `${base}_${++uniqueCounter}`
    while (usedNames.has(name.toUpperCase()))
    usedNames.add(name.toUpperCase())
    return name
  }

  const out: SourceLine[] = []
  const expand = (entry: SourceLine, depth: number): void => {
    const code = stripComment(entry.text).trim()
    const call = code.match(/^(?:([A-Za-z_][A-Za-z0-9_]*):\s*)?([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*))?$/)
    const def = call ? macros.get(call[2].toUpperCase()) : undefined
    if (!call || !def) {
      out.push(entry)
      return
    }
    const src = lines[entry.line - 1] ?? ''
    const col = src.length - src.trimStart().length + 1
    const len = stripComment(src).trim().length
    if (depth >= MAX_MACRO_DEPTH) {
      errors.push({ line: entry.line, message: `Macro "${def.name}" is expanded too deeply (does it call itself?)`, column: col, length: len })
      return
    }
    const args = splitMacroArgs(call[3] ?? '')
    if (args.length !== def.params.length) {
      errors.push({
        line: entry.line,
        message: `Macro "${def.name}" expects ${def.params.length} argument(s), found ${args.length}`,
        column: col,
        length: len,
      })
      return
    }
    const macroName = entry.macro ?? def.name
    if (call[1]) out.push({ text: `${call[1]}:`, line: entry.line, macro: entry.macro })

    // One pass over each body line, so an argument that happens to contain another parameter's
    // name isn't substituted again. "&" glues a substituted name to surrounding text (MASM).
    const replacements = new Map<string, string>()
    for (const l of def.locals) replacements.set(l.toUpperCase(), uniqueName(l))
    def.params.forEach((p, k) => replacements.set(p.toUpperCase(), args[k]))
    const names = [...replacements.keys()].map(escapeRegExp).join('|')
    const pattern = names ? new RegExp(`&?\\b(${names})\\b&?`, 'gi') : null
    for (const bodyLine of def.body) {
      const stripped = stripComment(bodyLine)
      const text = pattern ? stripped.replace(pattern, (_m, name: string) => replacements.get(name.toUpperCase()) ?? name) : stripped
      expand({ text, line: entry.line, macro: macroName }, depth + 1)
    }
  }
  for (const entry of rest) expand(entry, 0)
  return out
}

/**
 * Where program data starts. 0000h-03FFh is the 8086's Interrupt Vector
 * Table (256 entries x 4 bytes), so data goes above it and a program can
 * write vectors without overwriting its own variables.
 */
export const DATA_START = 0x0400

export function assemble(source: string): { instructions: Instruction[]; data: DataDeclaration[]; errors: AssembleError[] } {
  const instructions: Instruction[] = []
  const data: DataDeclaration[] = []
  const errors: AssembleError[] = []
  const declaredLabels = new Set<string>()
  let dataCursor = DATA_START
  const lines = source.split(/\r?\n/)
  const sourceLines = expandMacros(lines, errors)

  // Errors from a macro's body are reported on the line that called it, naming the macro, and
  // highlight the whole call (their own columns refer to the expanded text, not that line).
  const callSpan = (lineNo: number): { column: number; length: number } => {
    const src = lines[lineNo - 1] ?? ''
    return { column: src.length - src.trimStart().length + 1, length: stripComment(src).trim().length }
  }
  const inMacro = (e: AssembleError, macro: string): AssembleError =>
    ({ line: e.line, message: `In macro "${macro}": ${e.message}`, ...callSpan(e.line) })
  const macroOf = new Map<Instruction, string>()
  let pending: { macro?: string; errorsFrom: number; instructionsFrom: number } = { errorsFrom: 0, instructionsFrom: 0 }
  const tagMacroOutput = () => {
    const { macro } = pending
    if (!macro) return
    for (let k = pending.errorsFrom; k < errors.length; k++) errors[k] = inMacro(errors[k], macro)
    for (let k = pending.instructionsFrom; k < instructions.length; k++) macroOf.set(instructions[k], macro)
  }

  for (const entry of sourceLines) {
    tagMacroOutput()
    pending = { macro: entry.macro, errorsFrom: errors.length, instructionsFrom: instructions.length }
    const lineNo = entry.line
    const originalLine = entry.text

    let work = originalLine
    const commentIdx = work.indexOf(';')
    if (commentIdx >= 0) work = work.slice(0, commentIdx)

    let offset = work.length - work.trimStart().length
    work = work.trim()
    if (work.length === 0) continue

    // MASM/TASM-style boilerplate this simulator's flat-memory model has no
    // use for (segment/model declarations, END's optional entry-point
    // label) — recognized and skipped rather than erroring as an unknown
    // instruction, so a textbook/emu8086-style program can be pasted in
    // without stripping this scaffolding first.
    if (/^\.(MODEL|STACK|DATA|CODE|CONST|DOSSEG|STARTUP)\b/i.test(work)) continue
    if (/^ASSUME\b/i.test(work)) continue
    if (/^END(\s+[A-Za-z_][A-Za-z0-9_]*)?$/i.test(work)) continue
    // ORG sets the load offset of what follows (e.g. ORG 100h for a .COM-style
    // program). This simulator has a single flat, always-zero-based memory
    // model with no relocation, so there's nothing for it to actually do —
    // recognized and skipped like the other boilerplate directives above.
    if (/^ORG\b/i.test(work)) continue

    // "NAME PROC ..." starts a procedure — treated exactly like a standalone
    // "NAME:" label line (a NOP with that label attached) so CALLs to it
    // still resolve. "NAME ENDP" just closes it off; nothing to emit.
    const procMatch = work.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+PROC\b.*$/i)
    if (procMatch) {
      const name = procMatch[1]
      const nameCol = offset + 1
      if (declaredLabels.has(name)) {
        errors.push({ line: lineNo, message: `Label already defined: ${name}`, column: nameCol, length: name.length })
      } else {
        declaredLabels.add(name)
        instructions.push({ mnemonic: 'NOP', ops: [], label: name, line: lineNo, raw: originalLine.trim() })
      }
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*\s+ENDP\b/i.test(work)) continue

    const dataMatch = work.match(/^([A-Za-z_][A-Za-z0-9_]*):?\s+(DB|DW)\s+(.*)$/i)
    if (dataMatch) {
      const [, name, directive, itemsText] = dataMatch
      const nameCol = offset + 1
      if (declaredLabels.has(name)) {
        errors.push({ line: lineNo, message: `Label already defined: ${name}`, column: nameCol, length: name.length })
        continue
      }
      const itemsOffset = offset + (dataMatch[0].length - itemsText.length)
      const bytes = directive.toUpperCase() === 'DB'
        ? parseDbItems(itemsText, lineNo, itemsOffset, errors)
        : parseDwItems(itemsText, lineNo, itemsOffset, errors)
      if (bytes === null) continue
      declaredLabels.add(name)
      const width = directive.toUpperCase() === 'DB' ? 'byte' : 'word'
      data.push({ name, address: dataCursor, bytes, width, line: lineNo })
      dataCursor += bytes.length
      continue
    }

    let label: string | undefined
    const labelMatch = work.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/)
    if (labelMatch) {
      const name = labelMatch[1]
      const nameCol = offset + 1
      offset += labelMatch[0].length - labelMatch[2].length
      work = labelMatch[2].replace(/\s+$/, '')
      if (declaredLabels.has(name)) {
        errors.push({ line: lineNo, message: `Label already defined: ${name}`, column: nameCol, length: name.length })
      } else {
        declaredLabels.add(name)
        label = name
      }
      if (work.length === 0) {
        instructions.push({ mnemonic: 'NOP', ops: [], label, line: lineNo, raw: originalLine.trim() })
        continue
      }
    }

    let rep: RepPrefix | undefined
    const repMatch = work.match(/^(REP|REPE|REPZ|REPNE|REPNZ)\s+(.*)$/i)
    if (repMatch) {
      const repCol = offset + 1
      const repToken = repMatch[1].toUpperCase()
      rep = REP_PREFIXES[repToken]
      offset += repMatch[0].length - repMatch[2].length
      work = repMatch[2].replace(/\s+$/, '')
      if (work.length === 0) {
        errors.push({ line: lineNo, message: `${repToken} must be followed by a string instruction`, column: repCol, length: repMatch[1].length })
        continue
      }
    }

    const parts = work.split(/\s+/)
    const rawMnemonicToken = parts[0].toUpperCase()
    const mnemonicToken = MNEMONIC_ALIASES[rawMnemonicToken] ?? rawMnemonicToken
    if (!MNEMONICS.includes(mnemonicToken as Mnemonic)) {
      const suggestion = suggestMnemonic(mnemonicToken)
      const message = suggestion
        ? `Unknown instruction: "${parts[0]}". Did you mean "${suggestion}"?`
        : `Unknown instruction: "${parts[0]}"`
      errors.push({ line: lineNo, message, column: offset + 1, length: parts[0].length })
      continue
    }
    const mnemonic = mnemonicToken as Mnemonic
    if (rep && !STRING_MNEMONICS.has(mnemonic)) {
      errors.push({
        line: lineNo,
        message: `REP/REPE/REPNE can only be used with a string instruction (MOVSB, STOSB, LODSB, CMPSB, SCASB)`,
        column: offset + 1,
        length: mnemonic.length,
      })
      continue
    }
    const afterMnemonic = work.slice(parts[0].length)
    const opsLeadWs = afterMnemonic.length - afterMnemonic.trimStart().length
    const opsText = afterMnemonic.trim()
    const opsOffset = offset + parts[0].length + opsLeadWs
    const opEntries = opsText.length > 0 ? splitWithOffsets(opsText, opsOffset) : []
    const ops = opEntries.map((e) => parseOperand(e.text))

    if (!validateOperands(mnemonic, opsText, ops, opEntries, lineNo, offset + 1, mnemonic.length, errors)) continue

    instructions.push({ mnemonic, ops, label, rep, line: lineNo, raw: originalLine.trim() })
  }
  tagMacroOutput()

  const report = (instr: Instruction, e: AssembleError) => {
    const macro = macroOf.get(instr)
    errors.push(macro ? inMacro(e, macro) : e)
  }

  const codeLabelNames = new Set(instructions.filter((instr) => instr.label).map((instr) => instr.label!))
  const dataLabelNames = new Set(data.map((d) => d.name))

  function findColumn(lineNo: number, name: string): number | undefined {
    const idx = lines[lineNo - 1]?.indexOf(name)
    return idx !== undefined && idx >= 0 ? idx + 1 : undefined
  }

  // Case-insensitive whole-word search, used below to locate a mnemonic regardless of how it was
  // capitalized in the source (findColumn's plain indexOf wouldn't match "mov" against "MOV").
  function findWordColumn(lineNo: number, word: string): number | undefined {
    const line = lines[lineNo - 1]
    if (!line) return undefined
    const match = new RegExp(`\\b${word}\\b`, 'i').exec(line)
    return match ? match.index + 1 : undefined
  }

  for (const instr of instructions) {
    for (const op of instr.ops) {
      if (op.kind === 'label') {
        if (JUMP_MNEMONICS.has(instr.mnemonic)) {
          if (op.disp !== undefined) {
            report(instr, { line: instr.line, message: `A jump or call target cannot be OFFSET ${op.name} ± a number -- use a label`, column: findColumn(instr.line, op.name), length: op.name.length })
          } else if (!codeLabelNames.has(op.name)) {
            report(instr, { line: instr.line, message: `Undefined label: ${op.name}`, column: findColumn(instr.line, op.name), length: op.name.length })
          }
        } else if (!dataLabelNames.has(op.name)) {
          report(instr, { line: instr.line, message: `Undefined data label: ${op.name}`, column: findColumn(instr.line, op.name), length: op.name.length })
        }
      }
      if (op.kind === 'mem' && op.label && !dataLabelNames.has(op.label)) {
        report(instr, { line: instr.line, message: `Undefined data label: ${op.label}`, column: findColumn(instr.line, op.label), length: op.label.length })
      }
    }
  }

  // Now that every data address is known, OFFSET name ± k -- and OFFSET name where only a number
  // fits (ADD SI, OFFSET x) -- becomes a plain number. A bare OFFSET name in MOV/LEA stays a label
  // operand as it always was, so existing programs run (and cost cycles) exactly as before.
  const dataAddresses = new Map(data.map((d) => [d.name, d.address]))
  for (const instr of instructions) {
    if (JUMP_MNEMONICS.has(instr.mnemonic)) continue
    const spec = OPERAND_SPECS[instr.mnemonic] ?? []
    instr.ops = instr.ops.map((op, k): Operand => {
      if (op.kind !== 'label' || !op.offset) return op
      const address = dataAddresses.get(op.name)
      if (address === undefined) return op
      if (op.disp === undefined && spec[k]?.includes('label')) return op
      return { kind: 'imm', value: (address + (op.disp ?? 0)) & 0xffff }
    })
  }

  // Reference-manual operand rules that need every data label's declared width known up front
  // (a memory operand can reference a label declared later in the source), so -- like the
  // undefined-label checks above -- these run as a second pass over the fully-parsed program
  // rather than inline during the per-line parse.
  const dataWidths = new Map<string, 'byte' | 'word'>(data.map((d) => [d.name, d.width]))
  const AMBIGUOUS_MEM_MESSAGE = 'Size of memory operand is not specified (use BYTE PTR or WORD PTR)'

  for (const instr of instructions) {
    const [op1, op2] = instr.ops
    const mnemonicCol = findWordColumn(instr.line, instr.mnemonic)

    if ((instr.mnemonic === 'PUSH' || instr.mnemonic === 'POP') && op1?.kind === 'reg' && REG8_SET.has(op1.name)) {
      report(instr, {
        line: instr.line,
        message: `${instr.mnemonic} only works with 16-bit operands, not ${op1.name}`,
        column: findWordColumn(instr.line, op1.name),
        length: op1.name.length,
      })
      continue
    }

    if (instr.mnemonic === 'LEA' && op1?.kind === 'reg' && REG8_SET.has(op1.name)) {
      report(instr, {
        line: instr.line,
        message: `LEA destination must be a 16-bit register, not ${op1.name}`,
        column: findWordColumn(instr.line, op1.name),
        length: op1.name.length,
      })
      continue
    }

    if (instr.mnemonic === 'INT' && op1?.kind === 'imm' && (op1.value < 0 || op1.value > 255)) {
      report(instr, {
        line: instr.line,
        message: `INT operand must be between 0 and 255, found ${op1.value}`,
        column: findColumn(instr.line, String(op1.value)),
        length: String(op1.value).length,
      })
      continue
    }

    if (SHIFT_ROTATE_MNEMONICS.has(instr.mnemonic) && op2?.kind === 'reg' && op2.name !== 'CL') {
      report(instr, {
        line: instr.line,
        message: `${instr.mnemonic} count must be the CL register or an immediate number, not ${op2.name}`,
        column: findWordColumn(instr.line, op2.name),
        length: op2.name.length,
      })
      continue
    }

    // Shift/rotate's 2nd operand is always a count, never something that could tell us the 1st
    // operand's size -- so an unsized memory destination is ambiguous here exactly like it is for
    // the single-sized-operand group above.
    if ((SINGLE_SIZED_OPERAND_MNEMONICS.has(instr.mnemonic) || SHIFT_ROTATE_MNEMONICS.has(instr.mnemonic)) && isAmbiguousMem(op1)) {
      report(instr, { line: instr.line, message: AMBIGUOUS_MEM_MESSAGE, column: mnemonicCol, length: instr.mnemonic.length })
      continue
    }

    if (SAME_SIZE_MNEMONICS.has(instr.mnemonic) && op1 && op2) {
      const size1 = operandSizeHint(op1, dataWidths)
      const size2 = operandSizeHint(op2, dataWidths)

      if ((isAmbiguousMem(op1) && size2 === undefined) || (isAmbiguousMem(op2) && size1 === undefined)) {
        report(instr, { line: instr.line, message: AMBIGUOUS_MEM_MESSAGE, column: mnemonicCol, length: instr.mnemonic.length })
        continue
      }

      if (size1 && size2 && size1 !== size2) {
        report(instr, {
          line: instr.line,
          message: `${instr.mnemonic}: operand sizes do not match -- ${describeOperand(op1)} is ${size1 === 'byte' ? '8-bit' : '16-bit'}, ${describeOperand(op2)} is ${size2 === 'byte' ? '8-bit' : '16-bit'}`,
          column: mnemonicCol,
          length: instr.mnemonic.length,
        })
        continue
      }

      if (op2.kind === 'imm' && size1) {
        const [lo, hi] = size1 === 'byte' ? [-128, 255] : [-32768, 65535]
        if (op2.value < lo || op2.value > hi) {
          report(instr, {
            line: instr.line,
            message: `Immediate value ${op2.value} does not fit in ${size1 === 'byte' ? 'a byte' : 'a word'} (${lo}..${hi})`,
            column: findColumn(instr.line, String(op2.value)),
            length: String(op2.value).length,
          })
          continue
        }
      }
    }
  }

  return { instructions, data, errors }
}
