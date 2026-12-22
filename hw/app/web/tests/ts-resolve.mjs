// Lets Node's built-in test runner load the app's extensionless TS imports ("./rules", "@/lib/x").
// Run from web/:  node --import ./tests/ts-resolve.mjs --test tests/*.test.ts   (Node ≥ 22.18)
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

registerHooks({
  resolve(specifier, context, next) {
    let target = null;
    if (specifier.startsWith('@/')) target = path.join(webRoot, specifier.slice(2));
    else if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      target = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
    }
    if (target && !path.extname(target)) {
      for (const cand of [`${target}.ts`, `${target}.tsx`, path.join(target, 'index.ts')]) {
        if (existsSync(cand)) return next(pathToFileURL(cand).href, context);
      }
    } else if (target && specifier.startsWith('@/')) {
      return next(pathToFileURL(target).href, context);
    }
    return next(specifier, context);
  },
});
