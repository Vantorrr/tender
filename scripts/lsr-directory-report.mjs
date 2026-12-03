#!/usr/bin/env node
/**
 * Сводка по каталогу xlsx локальных смет (форма 4 / 15 граф).
 * Запуск из корня репозитория:
 *   node scripts/lsr-directory-report.mjs /путь/к/каталогу
 *
 * Колонки: файл, число позиций, сумма позиций (текущие цены, графа 12),
 * «ВСЕГО по смете», расхождение (сумма позиций минус ВСЕГО).
 * Накладные, прибыль и лимитированные затраты в сумму позиций не входят,
 * поэтому расхождение на реальной смете ожидаемо и не скрывается.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = process.argv[2];
if (!dir) {
  console.error("Использование: node scripts/lsr-directory-report.mjs <каталог с xlsx>");
  process.exit(1);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = path.join(root, "scripts/lsr-directory-report-run.mjs");
const result = spawnSync(process.execPath, ["--experimental-strip-types", "--import", `./scripts/lsr-alias-loader.mjs`, runner, path.resolve(dir)], {
  cwd: root,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
