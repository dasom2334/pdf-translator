import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFArray, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { stripTextObjects, removeTextObjects } from './pdf-text-stripper';
import { PdfExtractorService } from '../services/pdf-extractor.service';

const FIXTURE = path.join(__dirname, '../../../test/fixtures/compressed-two-column.pdf');

function readPageContent(doc: PDFDocument): string {
  const contents = doc.getPages()[0].node.get(PDFName.of('Contents'));
  const ref = contents instanceof PDFArray ? contents.asArray()[0] : contents;
  const stream = doc.context.lookup(ref);
  if (!(stream instanceof PDFRawStream)) throw new Error('content stream not found');
  return Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1');
}

describe('stripTextObjects', () => {
  it('압축된 콘텐츠 스트림에서도 텍스트 오브젝트를 제거한다', async () => {
    // 이 픽스처는 FlateDecode로 압축돼 있다 — 압축을 풀지 않는 구현은 여기서 실패한다.
    const doc = await PDFDocument.load(fs.readFileSync(FIXTURE));
    expect(readPageContent(doc)).toContain('BT');

    const removed = stripTextObjects(doc);

    expect(removed).toBe(6);
    expect(readPageContent(doc)).not.toContain('BT');
  });

  it('텍스트를 지워도 배경과 벡터 도형은 남는다', async () => {
    const doc = await PDFDocument.load(fs.readFileSync(FIXTURE));
    const before = readPageContent(doc);
    stripTextObjects(doc);
    const after = readPageContent(doc);

    // 배경 채움 — pdf-lib은 사각형을 re가 아니라 경로(m/l/h)로 그린다
    expect(after).toContain('0.85 0.45 0.3 rg');
    expect(after).toContain('400 300 l');
    expect(after).toContain('h\nf');
    // 원은 베지에 곡선으로 그려진다 — 곡선 연산자 개수가 보존돼야 한다
    const curves = (s: string) => (s.match(/\dc\n|\d c\n/g) ?? []).length;
    expect(curves(after)).toBe(curves(before));
  });

  it('제거 후 PDF에서 추출되는 텍스트 블록이 0개다', async () => {
    const doc = await PDFDocument.load(fs.readFileSync(FIXTURE));
    stripTextObjects(doc);
    const stripped = Buffer.from(await doc.save());

    const blocks = await new PdfExtractorService().extractBlocks(stripped);

    expect(blocks).toHaveLength(0);
  });

  it('페이지를 지정하면 그 페이지만 처리한다', async () => {
    const doc = await PDFDocument.load(fs.readFileSync(FIXTURE));
    const removed = stripTextObjects(doc, new Set([2])); // 픽스처는 1페이지짜리
    expect(removed).toBe(0);
    expect(readPageContent(doc)).toContain('BT');
  });
});

describe('removeTextObjects', () => {
  it('문자열 리터럴 안의 ET를 텍스트 오브젝트의 끝으로 오인하지 않는다', () => {
    const content = 'q\nBT\n(a ET b) Tj\nET\n1 0 0 RG\nQ\n';
    const { content: result, removed } = removeTextObjects(content);
    expect(removed).toBe(1);
    expect(result).not.toContain('Tj');
    expect(result).toContain('1 0 0 RG'); // BT 뒤 그래픽 연산자는 살아남는다
  });

  it('이스케이프된 괄호가 있는 문자열을 건너뛴다', () => {
    const content = 'BT\n(smiley \\) ET fake) Tj\nET\nS\n';
    const { removed, content: result } = removeTextObjects(content);
    expect(removed).toBe(1);
    expect(result.trim()).toBe('S');
  });

  it('인라인 이미지의 바이너리 데이터를 파싱하지 않는다', () => {
    const content = 'BI /W 2 /H 2 ID \x00BT(\xff\xfe EI2 EI\nBT\n(x) Tj\nET\nS\n';
    const { removed, content: result } = removeTextObjects(content);
    expect(removed).toBe(1);
    expect(result).toContain('BI'); // 이미지는 보존
    expect(result).not.toContain('(x) Tj');
  });

  it('여러 텍스트 오브젝트를 모두 제거한다', () => {
    const content = 'BT (a) Tj ET\n0 0 1 rg\nBT (b) Tj ET\n';
    const { removed, content: result } = removeTextObjects(content);
    expect(removed).toBe(2);
    expect(result).toContain('0 0 1 rg');
    expect(result).not.toContain('Tj');
  });

  it('ET로 닫히지 않은 BT가 있으면 아무것도 바꾸지 않는다', () => {
    const content = 'q\nBT\n(broken) Tj\nQ\n';
    const { content: result, removed } = removeTextObjects(content);
    expect(removed).toBe(0);
    expect(result).toBe(content);
  });

  it('텍스트가 없으면 그대로 둔다', () => {
    const content = '0.5 0.5 0.5 rg\n0 0 100 100 re\nf\n';
    expect(removeTextObjects(content)).toEqual({ content, removed: 0 });
  });
});
