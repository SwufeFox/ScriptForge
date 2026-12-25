import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tryResolveFile(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.mjs`,
    `${basePath}.js`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.tsx"),
    path.join(basePath, "index.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") {
      return nextResolve("next/server.js", context);
    }
    if (specifier === "next/dynamic") {
      return nextResolve("next/dynamic.js", context);
    }

    if (specifier.startsWith("@/")) {
      const resolved = tryResolveFile(path.join(repoRoot, "src", specifier.slice(2)));
      if (resolved) {
        return { url: resolved, shortCircuit: true };
      }
    }

    if (specifier.startsWith("agent-loop-dsl/")) {
      const resolved = tryResolveFile(path.join(repoRoot, "node_modules", specifier));
      if (resolved) {
        return { url: resolved, shortCircuit: true };
      }
    }

    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const resolved = tryResolveFile(path.resolve(parentDir, specifier));
      if (resolved) {
        return { url: resolved, shortCircuit: true };
      }
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url.startsWith("file:")) {
      if (url.endsWith(".css")) {
        return {
          format: "module",
          source: "export {};\n",
          shortCircuit: true,
        };
      }
      const filePath = fileURLToPath(url);
      if (url.includes("/node_modules/agent-loop-dsl/") && url.endsWith(".ts")) {
        const source = fs.readFileSync(filePath, "utf8");
        const { outputText } = ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2023,
          },
          fileName: filePath,
        });
        return {
          format: "module",
          source: outputText,
          shortCircuit: true,
        };
      }
      if (filePath.startsWith(repoRoot) && !filePath.includes(`${path.sep}node_modules${path.sep}`) && url.endsWith(".tsx")) {
        const source = fs.readFileSync(filePath, "utf8");
        const { outputText } = ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2023,
            jsx: ts.JsxEmit.ReactJSX,
          },
          fileName: filePath,
        });
        return {
          format: "module",
          source: outputText,
          shortCircuit: true,
        };
      }
    }
    return nextLoad(url, context);
  },
});
