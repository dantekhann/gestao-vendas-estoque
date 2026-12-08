import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Assets estáticos: inclui bibliotecas de terceiros já minificadas,
    // como o worker do pdfjs-dist. Lintá-las gera milhares de falsos
    // positivos em uma única linha ilegível.
    "public/**",
  ]),
]);

export default eslintConfig;