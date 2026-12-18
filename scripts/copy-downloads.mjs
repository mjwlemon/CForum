// 构建后把 downloads/ 里的静态下载物复制到 public/downloads/，并写入 _headers。
// vite build 用了 emptyOutDir，所以只能构建完再拷，不能直接放 public/ 里。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..', 'downloads');
const publicDir = path.resolve(here, '..', 'public');
const dest = path.join(publicDir, 'downloads');

if (fs.existsSync(src)) {
	fs.mkdirSync(dest, { recursive: true });
	for (const name of fs.readdirSync(src)) {
		const from = path.join(src, name);
		if (!fs.statSync(from).isFile()) continue;
		fs.copyFileSync(from, path.join(dest, name));
		console.log('[downloads] copied', name, fs.statSync(from).size, 'bytes');
	}
} else {
	console.log('[downloads] no downloads/ folder, skipped');
}

// 屏蔽缓慢/不可达的第三方 Cloudflare Insights 脚本，避免它阻塞页面首屏与 load 事件；
// 仍保留本站内联脚本与 Cloudflare Turnstile 所需的脚本来源。
const csp = "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https://challenges.cloudflare.com";
fs.mkdirSync(publicDir, { recursive: true });
fs.writeFileSync(path.join(publicDir, '_headers'), `/*\n  Content-Security-Policy: ${csp}\n`);
console.log('[headers] wrote public/_headers (CSP blocks cloudflareinsights beacon)');