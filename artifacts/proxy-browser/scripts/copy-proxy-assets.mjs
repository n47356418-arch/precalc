import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const publicDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "public",
);

const { scramjetPath } = require("@mercuryworkshop/scramjet/path");
const { controllerPath } = require("@mercuryworkshop/scramjet-controller/path");

const targets = [
  ["scramjet", scramjetPath],
  ["controller", controllerPath],
];

for (const [name, from] of targets) {
  if (!existsSync(from)) {
    throw new Error(`Missing proxy runtime files at ${from}. Run pnpm install.`);
  }
  const to = path.join(publicDir, name);
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  cpSync(from, to, {
    recursive: true,
    filter: (source) =>
      !source.includes(`${path.sep}types`) && !source.endsWith(".map"),
  });
}
