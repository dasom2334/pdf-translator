import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
} from 'pdf-lib';

/**
 * 원본 PDF에서 텍스트 오브젝트(BT…ET)만 제거한다. 그래픽(배경·도형·이미지)은 그대로 둔다.
 *
 * 이전 구현(stripBtEtFromPdfBytes)은 파일 raw 바이트에서 BT/ET를 찾았기 때문에 실전에서
 * 동작하지 않았다. 콘텐츠 스트림은 거의 항상 FlateDecode로 압축돼 있어 마커가 raw에
 * 나타나지 않는다. 여기서는 스트림을 풀고 → 지우고 → 다시 압축한다.
 *
 * 스캔 PDF처럼 글자가 이미지에 구워져 있으면 지울 것이 없다(제거 수 0).
 */
export function stripTextObjects(doc: PDFDocument, pageNumbers?: Set<number>): number {
  let removed = 0;
  doc.getPages().forEach((page, index) => {
    if (pageNumbers && !pageNumbers.has(index + 1)) return;
    removed += stripContents(doc, page.node.get(PDFName.of('Contents')));
    removed += stripFormXObjects(doc, page.node.get(PDFName.of('Resources')));
  });
  return removed;
}

/**
 * 페이지의 콘텐츠 스트림을 제자리에서 교체한다.
 *
 * Contents가 배열이면 **이어붙여서** 처리한다 — BT가 앞 스트림에서 열리고 ET가 뒤
 * 스트림에서 닫히는 PDF가 있어 스트림 하나씩 보면 짝을 못 찾는다. 결과는 첫 스트림에
 * 몰아넣고 나머지는 비운다(배열 구조와 참조는 그대로 유지).
 */
function stripContents(doc: PDFDocument, contents: unknown): number {
  const refs = collectStreamRefs(contents);
  if (refs.length === 0) return 0;

  const decoded = refs.map((ref) => decodeStream(doc, ref));
  if (decoded.some((chunk) => chunk === null)) return 0;

  const joined = (decoded as string[]).join('\n');
  const result = removeTextObjects(joined);
  if (result.removed === 0) return 0;

  doc.context.assign(refs[0], doc.context.flateStream(latin1ToBytes(result.content)));
  refs.slice(1).forEach((ref) => doc.context.assign(ref, doc.context.flateStream(new Uint8Array())));
  return result.removed;
}

/** Form XObject도 자체 콘텐츠 스트림을 갖는다 — 그 안의 텍스트도 지워야 원문이 남지 않는다. */
function stripFormXObjects(doc: PDFDocument, resources: unknown): number {
  const dict = doc.context.lookup(resources as PDFRef);
  if (!(dict instanceof PDFDict)) return 0;
  const xobjects = doc.context.lookup(dict.get(PDFName.of('XObject')));
  if (!(xobjects instanceof PDFDict)) return 0;

  let removed = 0;
  for (const key of xobjects.keys()) {
    const ref = xobjects.get(key);
    const stream = doc.context.lookup(ref);
    if (!(stream instanceof PDFRawStream)) continue;
    if (stream.dict.get(PDFName.of('Subtype')) !== PDFName.of('Form')) continue;
    removed += stripContents(doc, ref);
  }
  return removed;
}

function collectStreamRefs(contents: unknown): PDFRef[] {
  if (contents instanceof PDFArray) return contents.asArray().filter(isRef);
  return isRef(contents) ? [contents] : [];
}

function isRef(value: unknown): value is PDFRef {
  return value instanceof PDFRef;
}

function decodeStream(doc: PDFDocument, ref: PDFRef): string | null {
  const stream = doc.context.lookup(ref);
  if (!(stream instanceof PDFRawStream)) return null;
  try {
    return bytesToLatin1(decodePDFRawStream(stream).decode());
  } catch {
    // 알 수 없는 필터(예: 암호화) — 건드리지 않는 편이 안전하다.
    return null;
  }
}

// ---------------------------------------------------------------------------
// 콘텐츠 스트림 토크나이저
// ---------------------------------------------------------------------------

const WHITESPACE = new Set([' ', '\t', '\n', '\r', '\f', '\0']);
const DELIMITERS = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);

/**
 * BT…ET 구간을 제거한다.
 *
 * 정규식으로 하지 않는 이유: PDF 문자열 리터럴 `(...)` 안에 " ET "가 들어 있을 수 있고,
 * 인라인 이미지(BI…ID…EI)의 바이너리 데이터에는 아무 바이트나 올 수 있다. 토큰 단위로
 * 훑으면서 문자열·주석·인라인 이미지를 건너뛰어야 오탐이 없다.
 *
 * BT를 열고 ET로 닫지 못한 채 끝나면 **아무것도 바꾸지 않는다** — 깨진 스트림을 만드느니
 * 원문이 남는 편이 낫다.
 */
export function removeTextObjects(content: string): { content: string; removed: number } {
  const out: string[] = [];
  let removed = 0;
  let skipStart: number | null = null;
  let i = 0;

  const keep = (from: number, to: number) => {
    if (skipStart === null) out.push(content.slice(from, to));
  };

  while (i < content.length) {
    const ch = content[i];

    if (ch === '%') {
      const end = skipComment(content, i);
      keep(i, end);
      i = end;
      continue;
    }
    if (ch === '(') {
      const end = skipStringLiteral(content, i);
      keep(i, end);
      i = end;
      continue;
    }
    if (ch === '<' && content[i + 1] !== '<') {
      const end = skipHexString(content, i);
      keep(i, end);
      i = end;
      continue;
    }
    if (WHITESPACE.has(ch) || DELIMITERS.has(ch)) {
      keep(i, i + 1);
      i += 1;
      continue;
    }

    const end = readTokenEnd(content, i);
    const token = content.slice(i, end);

    if (token === 'BI') {
      const imageEnd = skipInlineImage(content, end);
      keep(i, imageEnd);
      i = imageEnd;
      continue;
    }
    if (token === 'BT' && skipStart === null) {
      skipStart = i;
      i = end;
      continue;
    }
    if (token === 'ET' && skipStart !== null) {
      skipStart = null;
      removed += 1;
      i = end;
      continue;
    }

    keep(i, end);
    i = end;
  }

  // 짝이 맞지 않는 BT — 원문을 그대로 돌려준다.
  if (skipStart !== null) return { content, removed: 0 };
  return { content: out.join(''), removed };
}

function readTokenEnd(content: string, start: number): number {
  let i = start;
  while (i < content.length && !WHITESPACE.has(content[i]) && !DELIMITERS.has(content[i])) i += 1;
  return i === start ? start + 1 : i;
}

function skipComment(content: string, start: number): number {
  let i = start;
  while (i < content.length && content[i] !== '\n' && content[i] !== '\r') i += 1;
  return i;
}

/** `(` 부터 짝이 맞는 `)` 까지. 괄호는 중첩될 수 있고 `\` 로 이스케이프된다. */
function skipStringLiteral(content: string, start: number): number {
  let i = start + 1;
  let depth = 1;
  while (i < content.length && depth > 0) {
    const ch = content[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    i += 1;
  }
  return i;
}

function skipHexString(content: string, start: number): number {
  const end = content.indexOf('>', start + 1);
  return end === -1 ? content.length : end + 1;
}

/** `BI … ID <바이너리> EI` — 데이터에 아무 바이트나 올 수 있어 EI 토큰으로만 끊는다. */
function skipInlineImage(content: string, start: number): number {
  const match = /[\s>\]]EI(?=[\s\]/<(]|$)/.exec(content.slice(start));
  return match ? start + match.index + match[0].length : content.length;
}

// ---------------------------------------------------------------------------
// latin1 <-> 바이트: 콘텐츠 스트림은 바이너리를 포함할 수 있어 무손실 매핑이 필요하다.
// ---------------------------------------------------------------------------

function bytesToLatin1(bytes: Uint8Array): string {
  let result = '';
  const CHUNK = 0x8000; // String.fromCharCode 인자 수 상한 회피
  for (let i = 0; i < bytes.length; i += CHUNK) {
    result += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return result;
}

function latin1ToBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}
