/**
 * 테스트 픽스처 생성기 — `npx ts-node test/fixtures/make-fixture.ts`
 *
 * 왜 스크립트로 두는가: 픽스처가 무엇을 담고 있는지 코드로 남겨야 감사할 수 있다.
 * 재생성은 거의 하지 않으므로 산출물(compressed-two-column.pdf)을 커밋해 쓴다.
 *
 * 이 픽스처가 반드시 갖춰야 하는 것:
 *  - **FlateDecode 콘텐츠 스트림.** pdf-lib이 페이지 콘텐츠 스트림을 저장할 때 이미
 *    FlateDecode로 압축하므로 별도 처리가 필요 없다(직접 한 번 더 압축하면 이중 압축이
 *    되어 뷰어가 못 읽는다 — 실제로 밟았다). 무압축 픽스처로 테스트하면 압축을 풀지 않는
 *    구현도 통과해버린다 — 기존 stripBtEtFromPdfBytes가 손으로 쓴 평문 픽스처로
 *    4/4 통과한 채 실전에서 무용지물이었던 원인이다.
 *  - **텍스트가 아닌 그래픽** — 배경 채움과 벡터 도형. 텍스트만 지우고 그래픽은 남는지
 *    검증하려면 지워지면 안 되는 대상이 있어야 한다.
 *  - **2단 레이아웃** — 단 클러스터링·문단 병합 검증용.
 */
import * as fs from 'fs';
import * as path from 'path';
import { PDFDocument, PDFName, PDFArray, PDFRawStream, rgb, StandardFonts } from 'pdf-lib';

const OUT = path.join(__dirname, 'compressed-two-column.pdf');

const PAGE = { width: 400, height: 300 };
const LEFT_COLUMN = [
  'The quick brown fox jumps over',
  'the lazy dog near the river',
  'bank at dawn.',
];
const RIGHT_COLUMN = [
  'Every good developer knows',
  'that untested assumptions',
  'become bugs.',
];

async function build(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([PAGE.width, PAGE.height]);
  const font = await doc.embedFont(StandardFonts.Helvetica);

  // 지워지면 안 되는 것 1 — 배경 채움
  page.drawRectangle({
    x: 0,
    y: 0,
    width: PAGE.width,
    height: PAGE.height,
    color: rgb(0.85, 0.45, 0.3),
  });
  // 지워지면 안 되는 것 2 — 벡터 도형
  page.drawCircle({ x: 340, y: 60, size: 30, color: rgb(1, 1, 1) });

  const draw = (lines: string[], x: number) =>
    lines.forEach((line, i) =>
      page.drawText(line, { x, y: 240 - i * 16, size: 9, font, color: rgb(0, 0, 0) }),
    );
  draw(LEFT_COLUMN, 30);
  draw(RIGHT_COLUMN, 210);

  return doc.save();
}

async function main(): Promise<void> {
  const bytes = await build();
  fs.writeFileSync(OUT, bytes);

  // 픽스처가 목적을 만족하는지 생성 시점에 확인한다 — 무압축으로 새어 나가면 이 파일을
  // 쓰는 테스트 전체가 검증력을 잃는다.
  const filter = await contentStreamFilter(bytes);
  if (String(filter) !== '/FlateDecode') {
    throw new Error(`콘텐츠 스트림이 압축되지 않았다: Filter=${String(filter)}`);
  }
  console.log(`${OUT} — ${(bytes.length / 1024).toFixed(1)}KB, Filter=${String(filter)}`);
}

async function contentStreamFilter(bytes: Uint8Array): Promise<unknown> {
  const doc = await PDFDocument.load(bytes);
  const contents = doc.getPages()[0].node.get(PDFName.of('Contents'));
  const ref = contents instanceof PDFArray ? contents.asArray()[0] : contents;
  const stream = doc.context.lookup(ref);
  return stream instanceof PDFRawStream ? stream.dict.get(PDFName.of('Filter')) : undefined;
}

void main();
