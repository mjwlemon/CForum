// 构建后把 downloads/ 里的静态下载物复制到 public/downloads/。
// vite build 用了 emptyOutDir，所以只能构建完再拷，不能直接放 public/ 里。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..', 'downloads');
const dest = path.resolve(here, '..', 'public', 'downloads');

if (!fs.existsSync(src)) {
	console.log('[downloads] no downloads/ folder, skipped');
	process.exit(0);
}

fs.mkdirSync(dest, { recursive: true });
for (const name of fs.readdirSync(src)) {
	const from = path.join(src, name);
	if (!fs.statSync(from).isFile()) continue;
	fs.copyFileSync(from, path.join(dest, name));
	console.log('[downloads] copied', name, fs.statSync(from).size, 'bytes');
}