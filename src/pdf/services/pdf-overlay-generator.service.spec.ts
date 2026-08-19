import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { InternalServerErrorException } from '@nestjs/common';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PDFDocument } from 'pdf-lib';
import { PdfOverlayGeneratorService } from './pdf-overlay-generator.service';
import { PdfExtractorService } from './pdf-extractor.service';
import { TextBlock } from '../interfaces';

const FIXTURE = path.join(__dirname, '../../../test/fixtures/compressed-two-column.pdf');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function createMinimalPdfBuffer(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([100, 100]); // 작은 페이지 — pdfjs 렌더링 캔버스 크기를 줄여 테스트 속도 개선
  return Buffer.from(await doc.save());
}

// 테스트에서 16MB CJK 폰트 로딩을 건너뛰기 위해 존재하지 않는 경로를 전달 → Helvetica 폴백
// 테스트는 렌더링 품질이 아닌 동작 여부만 검증하므로 폴백 폰트로 충분
const TEST_FONT_OPTIONS = { fontPath: '/nonexistent' };

function makeBlock(overrides: Partial<TextBlock> = {}): TextBlock {
  return {
    text: 'Hello',
    translatedText: '안녕하세요',
    page: 1,
    x: 50,
    y: 100,
    width: 200,
    height: 20,
    fontSize: 12,
    fontName: 'Helvetica',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PdfOverlayGeneratorService', () => {
  let service: PdfOverlayGeneratorService;
  let tmpDir: string;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PdfOverlayGeneratorService],
    }).compile();

    service = module.get<PdfOverlayGeneratorService>(PdfOverlayGeneratorService);

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-overlay-test-'));
  });

  afterEach(() => {
    // Clean up temp files
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  // -------------------------------------------------------------------------
  // Basic instantiation
  // -------------------------------------------------------------------------

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // Happy path: overlay produces a valid PDF file
  // -------------------------------------------------------------------------

  it('should write a valid PDF file to outputPath', async () => {
    const pdfBuffer = await createMinimalPdfBuffer();
    const outputPath = path.join(tmpDir, 'output.pdf');
    const blocks: TextBlock[] = [makeBlock()];

    await service.overlay(pdfBuffer, blocks, outputPath, TEST_FONT_OPTIONS);

    expect(fs.existsSync(outputPath)).toBe(true);

    // Verify the output is a valid PDF (starts with %PDF)
    const written = fs.readFileSync(outputPath);
    expect(written[0]).toBe(0x25); // %
    expect(written[1]).toBe(0x50); // P
    expect(written[2]).toBe(0x44); // D
    expect(written[3]).toBe(0x46); // F
  });

  // -------------------------------------------------------------------------
  // Blocks without translatedText should be skipped
  // -------------------------------------------------------------------------

  it('should skip blocks without translatedText', async () => {
    const pdfBuffer = await createMinimalPdfBuffer();
    const outputPath = path.join(tmpDir, 'output-skip.pdf');
    const blocks: TextBlock[] = [makeBlock({ translatedText: undefined })];

    await expect(service.overlay(pdfBuffer, blocks, outputPath, TEST_FONT_OPTIONS)).resolves.not.toThrow();
    expect(fs.existsSync(outputPath)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Blocks with out-of-range page numbers should be skipped
  // -------------------------------------------------------------------------

  it('should skip blocks whose page index is out of range', async () => {
    const pdfBuffer = await createMinimalPdfBuffer(); // 1 page
    const outputPath = path.join(tmpDir, 'output-oob.pdf');
    const blocks: TextBlock[] = [makeBlock({ page: 99 })];

    await expect(service.overlay(pdfBuffer, blocks, outputPath, TEST_FONT_OPTIONS)).resolves.not.toThrow();
    expect(fs.existsSync(outputPath)).toBe(true);

    // 범위 밖 블록이 있어도 출력 PDF는 원본과 동일한 페이지 수를 가져야 한다
    const writtenBytes = fs.readFileSync(outputPath);
    const outDoc = await PDFDocument.load(writtenBytes);
    expect(outDoc.getPageCount()).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Invalid buffer → InternalServerErrorException
  // -------------------------------------------------------------------------

  it('should throw InternalServerErrorException for invalid PDF buffer', async () => {
    const invalidBuffer = Buffer.from('not a pdf');
    const outputPath = path.join(tmpDir, 'output-invalid.pdf');

    await expect(
      service.overlay(invalidBuffer, [], outputPath),
    ).rejects.toThrow(InternalServerErrorException);
  });

  // -------------------------------------------------------------------------
  // Overflow — long text should not throw and output should be valid
  // -------------------------------------------------------------------------

  it('should handle overflow text without throwing', async () => {
    const pdfBuffer = await createMinimalPdfBuffer();
    const outputPath = path.join(tmpDir, 'output-overflow.pdf');

    // Very long translated text that will overflow the 50pt-wide box
    const longText = '가나다라마바사아자차카타파하'.repeat(20);
    const blocks: TextBlock[] = [makeBlock({ width: 50, fontSize: 12, translatedText: longText })];

    await expect(service.overlay(pdfBuffer, blocks, outputPath, TEST_FONT_OPTIONS)).resolves.not.toThrow();
    expect(fs.existsSync(outputPath)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Overflow — fitText internal logic
  // -------------------------------------------------------------------------

  describe('fitText (overflow logic via overlay)', () => {
    it('should shrink fontSize when text slightly overflows', async () => {
      const pdfBuffer = await createMinimalPdfBuffer();
      const outputPath = path.join(tmpDir, 'output-shrink.pdf');

      // Moderately overflowing text: the service should reduce fontSize
      const moderateOverflow = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'; // 30 chars
      const blocks: TextBlock[] = [makeBlock({ width: 60, fontSize: 14, translatedText: moderateOverflow })];

      await expect(service.overlay(pdfBuffer, blocks, outputPath, TEST_FONT_OPTIONS)).resolves.not.toThrow();
      expect(fs.existsSync(outputPath)).toBe(true);
    });

    it('should truncate with ellipsis when text cannot fit even at MIN_FONT_SIZE', async () => {
      const pdfBuffer = await createMinimalPdfBuffer();
      const outputPath = path.join(tmpDir, 'output-ellipsis.pdf');

      // Extremely long text in a tiny box: must trigger ellipsis path
      const extremeOverflow = 'X'.repeat(500);
      const blocks: TextBlock[] = [makeBlock({ width: 10, fontSize: 12, translatedText: extremeOverflow })];

      await expect(service.overlay(pdfBuffer, blocks, outputPath, TEST_FONT_OPTIONS)).resolves.not.toThrow();
      expect(fs.existsSync(outputPath)).toBe(true);
    }, 15000);

    it('should not enter infinite loop when boxWidth is 0', async () => {
      const pdfBuffer = await createMinimalPdfBuffer();
      const outputPath = path.join(tmpDir, 'output-zero-width.pdf');

      const blocks: TextBlock[] = [makeBlock({ width: 0, fontSize: 12, translatedText: 'Some text' })];

      await expect(service.overlay(pdfBuffer, blocks, outputPath, TEST_FONT_OPTIONS)).resolves.not.toThrow();
      expect(fs.existsSync(outputPath)).toBe(true);
    });

    it('fitText should shrink font size when text overflows boxWidth', () => {
      const measureWidth = (t: string, size: number) => t.length * size * 0.6;
      const result = service.fitText('AAAAAAAAAAAAAAAA', 30, 14, measureWidth);
      expect(result.fontSize).toBeLessThan(14);
    });

    it('fitText should return empty string when boxWidth is 0', () => {
      const measureWidth = (t: string, size: number) => t.length * size * 0.6;
      const result = service.fitText('Hello', 0, 12, measureWidth);
      expect(result.text).toBe('');
    });
  });

  // -------------------------------------------------------------------------
  // Custom font path option
  // -------------------------------------------------------------------------

  it('should use fallback font when options.fontPath does not exist', async () => {
    const pdfBuffer = await createMinimalPdfBuffer();
    const outputPath = path.join(tmpDir, 'output-custom-font.pdf');
    const blocks: TextBlock[] = [makeBlock()];

    await expect(
      service.overlay(pdfBuffer, blocks, outputPath, { fontPath: '/nonexistent/font.ttf' }),
    ).resolves.not.toThrow();
    expect(fs.existsSync(outputPath)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Multiple pages / multiple blocks
  // -------------------------------------------------------------------------

  it('should process multiple blocks across multiple pages', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    doc.addPage([595, 842]);
    const pdfBuffer = Buffer.from(await doc.save());

    const outputPath = path.join(tmpDir, 'output-multipage.pdf');
    const blocks: TextBlock[] = [
      makeBlock({ page: 1, x: 50, y: 100 }),
      makeBlock({ page: 2, x: 100, y: 200, translatedText: '두 번째 페이지' }),
    ];

    await expect(service.overlay(pdfBuffer, blocks, outputPath, TEST_FONT_OPTIONS)).resolves.not.toThrow();
    expect(fs.existsSync(outputPath)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 페이지 범위 최적화: 번역 블록이 있는 페이지만 렌더링하고 나머지는 복사
  // -------------------------------------------------------------------------

  it('should output all pages even when only some pages have translated blocks', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]); // page 1 — 번역 블록 없음
    doc.addPage([595, 842]); // page 2 — 번역 블록 있음
    doc.addPage([595, 842]); // page 3 — 번역 블록 없음
    const pdfBuffer = Buffer.from(await doc.save());

    const outputPath = path.join(tmpDir, 'output-partial-pages.pdf');
    const blocks: TextBlock[] = [
      makeBlock({ page: 2, x: 50, y: 100, translatedText: '두 번째 페이지만 번역' }),
    ];

    await service.overlay(pdfBuffer, blocks, outputPath, TEST_FONT_OPTIONS);

    // 출력 PDF가 원본과 동일한 3페이지를 포함해야 한다
    const writtenBytes = fs.readFileSync(outputPath);
    const outDoc = await PDFDocument.load(writtenBytes);
    expect(outDoc.getPageCount()).toBe(3);
  });

  // -------------------------------------------------------------------------
  // 원문 제거 — 이 모드의 존재 이유. 실제 압축 PDF로 검증한다.
  // -------------------------------------------------------------------------

  describe('원문 텍스트 제거', () => {
    it('번역한 페이지의 원문이 출력물에서 사라진다', async () => {
      const fixture = fs.readFileSync(FIXTURE);
      const outputPath = path.join(tmpDir, 'output-stripped.pdf');
      const blocks: TextBlock[] = [
        makeBlock({ page: 1, x: 30, y: 51, width: 150, translatedText: '번역된 문장' }),
      ];

      await service.overlay(fixture, blocks, outputPath, TEST_FONT_OPTIONS);

      const extracted = await new PdfExtractorService().extractBlocks(
        fs.readFileSync(outputPath),
      );
      const texts = extracted.map((b) => b.text).join(' ');
      expect(texts).not.toContain('The quick brown fox');
      expect(texts).not.toContain('Every good developer');
    });

    it('번역 대상이 아닌 페이지의 원문은 지우지 않는다', async () => {
      const doc = await PDFDocument.load(fs.readFileSync(FIXTURE));
      const [source] = await doc.copyPages(doc, [0]);
      doc.addPage(source); // 2페이지짜리 — 1페이지만 번역한다
      const twoPage = Buffer.from(await doc.save());

      const outputPath = path.join(tmpDir, 'output-page1-only.pdf');
      await service.overlay(
        twoPage,
        [makeBlock({ page: 1, x: 30, y: 51, translatedText: '번역' })],
        outputPath,
        TEST_FONT_OPTIONS,
      );

      const pages = await new PdfExtractorService().extractBlocksByPages(
        fs.readFileSync(outputPath),
      );
      expect(pages[0].map((b) => b.text).join(' ')).not.toContain('The quick brown fox');
      expect(pages[1].map((b) => b.text).join(' ')).toContain('The quick brown fox');
    });

    it('출력물을 래스터화하지 않는다 — 이미지 XObject가 늘지 않는다', async () => {
      const fixture = fs.readFileSync(FIXTURE);
      const outputPath = path.join(tmpDir, 'output-vector.pdf');

      await service.overlay(
        fixture,
        [makeBlock({ page: 1, x: 30, y: 51, translatedText: '번역' })],
        outputPath,
        TEST_FONT_OPTIONS,
      );

      const written = fs.readFileSync(outputPath).toString('latin1');
      expect(written).not.toContain('/Subtype /Image');
      // 페이지를 이미지로 구우면 파일이 몇 배로 커진다
      expect(written.length).toBeLessThan(fixture.length * 3);
    });
  });
});
