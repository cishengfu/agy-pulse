import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
export const MAX_UI_BYTES = 120 * 1024;

export async function buildUi(uiDir = UI_DIR) {
  const entryJs = path.join(uiDir, 'src', 'app.js');
  const templatePath = path.join(uiDir, 'src', 'template.html');
  const stylesPath = path.join(uiDir, 'src', 'styles.css');

  const bundled = await esbuild.build({
    entryPoints: [entryJs],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    charset: 'utf8',
    minify: true,
  });

  const jsCode = bundled.outputFiles?.[0]?.text || '';
  if (!jsCode.trim()) {
    throw new Error('esbuild 打包结果为空');
  }

  const template = fs.readFileSync(templatePath, 'utf8').replace(/\r\n?/g, '\n');
  const rawCss = fs.readFileSync(stylesPath, 'utf8');
  const cssResult = await esbuild.transform(rawCss, {
    loader: 'css',
    charset: 'utf8',
    minify: true,
  });
  const cssCode = cssResult.code || rawCss;
  const safeJs = jsCode.replace(/<\/(script)/gi, '<\\/$1');

  const html = template
    .replace('/*__CSS__*/', () => cssCode)
    .replace('/*__JS__*/', () => safeJs)
    .replace(/\r\n?/g, '\n');

  const byteLen = Buffer.byteLength(html, 'utf8');
  if (byteLen === 0 || byteLen > MAX_UI_BYTES) {
    throw new Error(`pulse.html 体积异常：${byteLen} bytes（上限 ${MAX_UI_BYTES} bytes）`);
  }

  fs.writeFileSync(path.join(uiDir, 'pulse.html'), html, 'utf8');
  return byteLen;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildUi().then((bytes) => {
    console.log(`已打包哈基信使单文件面板 ui/pulse.html（${bytes} B / 上限 ${MAX_UI_BYTES} B）`);
  }).catch((err) => {
    console.error('[agy-pulse:build-ui]', err);
    process.exit(1);
  });
}
