import { reportLsrDirectory } from "../src/server/lsr-sheet.ts";

const dir = process.argv[2];
if (!dir) {
  console.error("Не передан каталог");
  process.exit(1);
}
process.stdout.write(`${await reportLsrDirectory(dir)}\n`);
