import * as fs from 'fs';
import * as path from 'path';
import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { PDFDocument, PDFFont, rgb, StandardFonts } from 'pdf-lib';
import * as fontkit from '@pdf-lib/fontkit';
import { IPdfOverlayGenerator, PdfGenerateOptions, TextBlock } from '../interfaces';
import { stripTextObjects } from '../utils/pdf-text-stripper';

const MIN_FONT_SIZE = 4;
const ELLIPSIS = '...';

/**
 * Default bundled font path (Noto Sans CJK KR).
 * Falls back to a standard font if the file doesn't exist.
 */
const DEFAULT_FONT_PATH = path.resolve(
  __dirname,
  '../../../assets/fonts/NotoSansCJKkr-Regular.otf',
);

/**
 * overlay 모드 — 원본 PDF에서 텍스트 오브젝트만 지우고 같은 좌표에 번역문을 그린다.
 *
 * 원본은 그대로 둔다. 페이지를 이미지로 굽지 않으므로 배경·도형·이미지가 벡터 품질로
 * 남고, 출력물의 텍스트는 진짜 텍스트라 선택·검색이 된다.
 *
 * 이전 구현은 페이지를 144dpi로 래스터화해 배경으로 깔고 그 위에 흰 박스를 그렸다.
 * 원문 텍스트 오브젝트를 지울 수 없다는 전제(Issue #50) 때문이었는데, 그 전제가 틀렸다 —
 * 압축된 콘텐츠 스트림을 풀면 지울 수 있다. `pdf-text-stripper.ts` 참조.
 */
@Injectable()
export class PdfOverlayGeneratorService implements IPdfOverlayGenerator {
  private readonly logger = new Logger(PdfOverlayGeneratorService.name);
  // 같은 경로의 폰트 파일은 첫 호출에만 읽고 이후 재사용 — 16MB I/O 중복 방지
  private readonly fontBytesCache = new Map<string, Buffer>();

  private readFontBytes(fontPath: string): Buffer | null {
    if (this.fontBytesCache.has(fontPath)) return this.fontBytesCache.get(fontPath)!;
    if (!fs.existsSync(fontPath)) return null;
    const bytes = Buffer.from(fs.readFileSync(fontPath));
    this.fontBytesCache.set(fontPath, bytes);
    return bytes;
  }

  /**
   * Fit text into the given width using font size shrinking and ellipsis truncation.
   */
  fitText(
    text: string,
    boxWidth: number,
    originalSize: number,
    measureWidth: (t: string, size: number) => number,
  ): { text: string; fontSize: number } {
    let fontSize = originalSize;
    while (fontSize > MIN_FONT_SIZE && measureWidth(text, fontSize) > boxWidth) {
      fontSize -= 0.5;
    }

    if (measureWidth(text, fontSize) > boxWidth) {
      if (boxWidth <= 0) {
        return { text: '', fontSize };
      }
      let truncated = text;
      while (
        truncated.length > 0 &&
        measureWidth(truncated + ELLIPSIS, fontSize) > boxWidth
      ) {
        truncated = truncated.slice(0, -1);
      }
      if (truncated.length === 0) {
        return { text: '', fontSize };
      }
      return { text: truncated + ELLIPSIS, fontSize };
    }

    return { text, fontSize };
  }

  async overlay(
    originalBuffer: Buffer,
    blocks: TextBlock[],
    outputPath: string,
    options?: PdfGenerateOptions,
  ): Promise<void> {
    const blocksByPage = new Map<number, TextBlock[]>();
    for (const block of blocks) {
      if (!block.translatedText) continue;
      if (!blocksByPage.has(block.page)) blocksByPage.set(block.page, []);
      blocksByPage.get(block.page)!.push(block);
    }

    let pdfDoc: PDFDocument;
    try {
      pdfDoc = await PDFDocument.load(originalBuffer);
    } catch (err) {
      throw new InternalServerErrorException(
        `원본 PDF를 열지 못했습니다: ${(err as Error).message}`,
      );
    }
    pdfDoc.registerFontkit(fontkit);

    // 번역문을 그릴 페이지에서만 원문을 지운다 — --pages로 일부만 번역했을 때
    // 나머지 페이지의 원문이 사라지면 안 된다.
    const removed = stripTextObjects(pdfDoc, new Set(blocksByPage.keys()));
    if (blocksByPage.size > 0 && removed === 0) {
      // 스캔 PDF이거나 암호화된 스트림 — 원문이 남은 채 번역문이 겹쳐 그려진다.
      this.logger.warn(
        '원문 텍스트를 제거하지 못했습니다. 원문 위에 번역문이 겹칠 수 있습니다 ' +
          '(스캔 PDF이거나 콘텐츠 스트림을 해석할 수 없는 경우).',
      );
    }

    const font = await this.embedFont(pdfDoc, options?.fontPath ?? DEFAULT_FONT_PATH);
    const pageCount = pdfDoc.getPageCount();

    for (const [pageNumber, pageBlocks] of blocksByPage) {
      if (pageNumber < 1 || pageNumber > pageCount) {
        this.logger.warn(`페이지 ${pageNumber}이 원본 범위를 벗어나 건너뜁니다.`);
        continue;
      }
      const page = pdfDoc.getPage(pageNumber - 1);
      const { height } = page.getSize();

      // 회전된 페이지는 추출 좌표계(pdfjs 뷰포트)와 그리기 좌표계가 어긋난다.
      if (page.getRotation().angle % 360 !== 0) {
        this.logger.warn(
          `페이지 ${pageNumber}이 ${page.getRotation().angle}도 회전돼 있어 번역문 위치가 어긋날 수 있습니다.`,
        );
      }

      for (const block of pageBlocks) {
        this.drawBlock(page, block, height, font);
      }
    }

    await this.write(pdfDoc, outputPath);
  }

  private async embedFont(pdfDoc: PDFDocument, fontPath: string): Promise<PDFFont> {
    try {
      const fontBytes = this.readFontBytes(fontPath);
      if (fontBytes) {
        // subset: true를 쓰면 안 된다. 번들 폰트가 CFF 기반 OTF(Noto Sans CJK KR)인데
        // pdf-lib의 CFF 서브셋이 글리프를 흘린다 — 문자열이 수십 개를 넘어가면 라틴 글자
        // 상당수가 빈칸으로 렌더된다(실측: 43줄에서 재현, 2줄에서는 정상).
        // 대가는 폰트 통째 임베딩(약 13MB)이다. glyf 기반 TTF로 교체하면 되살릴 수 있다.
        const font = await pdfDoc.embedFont(fontBytes, { subset: false });
        if (fontBytes.length > 4 * 1024 * 1024) {
          this.logger.warn(
            `폰트를 통째로 임베딩합니다 (${Math.round(fontBytes.length / 1024 / 1024)}MB) — ` +
              '출력 PDF가 그만큼 커집니다. --font로 더 작은 TTF를 지정하면 줄어듭니다.',
          );
        }
        return font;
      }
      this.logger.warn(
        `폰트 파일을 찾을 수 없어 Helvetica로 대체합니다 (${fontPath}). ` +
          '한글 등 CJK 문자는 렌더링되지 않습니다.',
      );
    } catch (err) {
      this.logger.warn(
        `폰트 임베딩에 실패해 Helvetica로 대체합니다 (${fontPath}): ${(err as Error).message}. ` +
          '한글 등 CJK 문자는 렌더링되지 않습니다.',
      );
    }
    return pdfDoc.embedFont(StandardFonts.Helvetica);
  }

  private drawBlock(
    page: ReturnType<PDFDocument['getPage']>,
    block: TextBlock,
    pageHeight: number,
    font: PDFFont,
  ): void {
    // TextBlock은 좌상단 원점, pdf-lib은 좌하단 원점이다.
    const pdfY = pageHeight - block.y - block.height;

    const measureWidth = (t: string, size: number): number => {
      try {
        return font.widthOfTextAtSize(t, size);
      } catch {
        return t.length * size * 0.6;
      }
    };

    const { text, fontSize } = this.fitText(
      block.translatedText!,
      block.width,
      block.fontSize,
      measureWidth,
    );
    if (!text) return;

    try {
      page.drawText(text, {
        x: block.x,
        y: pdfY + (block.height - fontSize) / 2,
        size: fontSize,
        font,
        color: rgb(0, 0, 0),
      });
    } catch (err) {
      this.logger.warn(
        `블록 렌더링 실패 (page=${block.page}, x=${block.x}, y=${block.y}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async write(pdfDoc: PDFDocument, outputPath: string): Promise<void> {
    let pdfBytes: Uint8Array;
    try {
      pdfBytes = await pdfDoc.save();
    } catch (err) {
      throw new InternalServerErrorException(
        `오버레이 PDF 직렬화 실패: ${(err as Error).message}`,
      );
    }

    try {
      const dir = path.dirname(outputPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(outputPath, pdfBytes);
    } catch (err) {
      throw new InternalServerErrorException(
        `오버레이 PDF 저장 실패 (${outputPath}): ${(err as Error).message}`,
      );
    }
  }
}
