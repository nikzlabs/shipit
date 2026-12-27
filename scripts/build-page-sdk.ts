/**
 * Writes `window.shipit` as a plain script for pages that ShipIt's preview proxy does not serve
 * (docs/356-hosted-previews). Run `npx tsx scripts/build-page-sdk.ts` after changing
 * `agent-interface-sdk/bootstrap.ts`; `build-page-sdk.test.ts` fails when the file is stale.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const BOOTSTRAP = new URL("../src/server/shared/agent-interface-sdk/bootstrap.ts", import.meta.url);
export const PAGE_SDK_FILE = new URL("../src/server/shipit-docs/agent-interface-sdk.js", import.meta.url);

export function buildPageSdk(): string {
  const source = ts.createSourceFile(
    "bootstrap.ts", fs.readFileSync(BOOTSTRAP, "utf-8"), ts.ScriptTarget.ES2022, true,
  );
  const install = source.statements.find(
    (s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "installShipItPageSdk",
  );
  if (!install) throw new Error("bootstrap.ts no longer declares installShipItPageSdk");
  const { outputText } = ts.transpileModule(install.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  return [
    "// ShipIt page SDK: defines window.shipit in a hosted preview. Generated; do not edit.",
    "// Load it before the page's own scripts. See /shipit-docs/agent-interface-sdk.md.",
    "(function () {",
    outputText.trimEnd(),
    "installShipItPageSdk();",
    "})();",
    "",
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(PAGE_SDK_FILE, buildPageSdk());
}
