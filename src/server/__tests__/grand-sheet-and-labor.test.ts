import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { parseGrandBuffer } from "@/server/grand-smeta";
import { inspectLsrWorkbook } from "@/server/lsr-sheet";

async function bytes(build: (wb: ExcelJS.Workbook) => void): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  build(wb);
  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out);
}

describe("GRAND workbook sheet and labor rows", () => {
  it("reads the estimate sheet when the title page is first", async () => {
    const buf = await bytes((wb) => {
      const title = wb.addWorksheet("Титул");
      title.getCell(1, 1).value = "Титульный лист";
      const estimate = wb.addWorksheet("Смета");
      estimate.getCell(1, 1).value = "Наименование программного продукта";
      estimate.getCell(1, 2).value = "ГРАНД-Смета";
      estimate.getCell(5, 1).value = "№ п/п";
      estimate.getCell(5, 2).value = "Обоснование";
      estimate.getCell(8, 1).value = "1";
      estimate.getCell(8, 2).value = "ГЭСН01-01-001";
      estimate.getCell(8, 3).value = "Разработка грунта";
      estimate.getCell(8, 6).value = "м3";
      estimate.getCell(8, 9).value = 10;
      estimate.getCell(9, 3).value = "ЗТ";
      estimate.getCell(9, 6).value = "чел.-ч";
      estimate.getCell(9, 9).value = 22;
    });
    const parsed = await parseGrandBuffer(buf);
    expect(parsed?.sheetName).toBe("Смета");
    const work = parsed?.positions.find((position) => position.isWorkItem);
    expect(work?.laborHours).toBe(22);
    expect(work?.code).toBe("ГЭСН01-01-001");
  });

  it("does not call a cashflow sheet a 15-column estimate", async () => {
    const buf = await bytes((wb) => {
      const ws = wb.addWorksheet("БДДС");
      ws.getCell(1, 1).value = "БДДС";
      ws.getCell(2, 1).value = "Форма 4я";
      ws.getCell(3, 2).value = "объем";
      for (let col = 1; col <= 15; col += 1) ws.getCell(4, col).value = col;
    });
    const report = await inspectLsrWorkbook(buf);
    expect(report.reason).toMatch(/БДДС/);
    expect(report.reason).not.toMatch(/шапка 15 граф/);
  });
});
