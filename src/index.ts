
import { sendEmail } from './smtp';
import { generateIdenticon } from './identicon';
import { uploadImage, deleteImage, listAllKeys, getPublicUrl, getKeyFromUrl, getUserStorageBytes, S3Env } from './s3';
import * as OTPAuth from 'otpauth';
import { Security, UserPayload } from './security';

let messagesTableReady = false;
let schemaColsReady = false;
let schemaReady = false;

// ===== 分区（Space）：站点顶层分流，两个社区内容互不混杂，用户可自行切换 =====
const SPACES = [
	{ key: 'study', name: '学习交流', short: '学习', desc: '课程、科研、学术与日常学习讨论' },
	{ key: 'wt', name: '战争雷霆 MOD', short: '战雷', desc: 'wop 版本发布、MOD 安装与玩法交流' }
];
const SPACE_KEYS = ['study', 'wt'];
function normalizeSpace(v: any): string {
	const k = String(v || '').trim().toLowerCase();
	return SPACE_KEYS.indexOf(k) === -1 ? 'study' : k;
}

// In-site inbox table: suggestions from visitors land here for the admins.
async function ensureMessagesTable(db: any) {
	if (messagesTableReady) return;
	await db.prepare(
		`CREATE TABLE IF NOT EXISTS messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	to_user_id INTEGER NOT NULL,
	from_user_id INTEGER,
	from_name TEXT,
	kind TEXT DEFAULT 'suggest',
	title TEXT,
	content TEXT NOT NULL,
	contact TEXT,
	ip TEXT,
	is_read INTEGER DEFAULT 0,
	created_at TEXT DEFAULT (datetime('now'))
)`
	).run();
	messagesTableReady = true;
}

interface DBUser {
    id: number;
    email: string;
    username: string;
    password: string;
    verified: number;
    role?: string;
    avatar_url?: string;
    totp_secret?: string;
    totp_enabled?: number;
    email_notifications?: number;
    reset_token?: string;
    reset_token_expires?: number;
    pending_email?: string;
    verification_token?: string;
    email_change_token?: string;
}

interface PostAuthorInfo {
    title: string;
    author_id: number;
    email: string;
    email_notifications: number;
    username: string;
}

interface DBUserEmail { email: string; }
interface DBUserTotp { totp_secret: string; }
interface DBCount { count: number; }
interface DBSetting { value: string; }

// Utility to extract stored-file URLs from Markdown content.
// Covers inline images (![alt](url)) and plain attachments ([name](url?download=...)),
// so that deleting/editing a post reclaims every object it uploaded.
function extractImageUrls(content: string): string[] {
	if (!content) return [];
	const urls: string[] = [];
	const regex = /!?\[[^\]]*\]\(([^)\s]+)\)/g;
	let match;
	while ((match = regex.exec(content)) !== null) {
		const raw = match[1].split('#')[0].split('?')[0];
		if (!raw.includes('/r2/') && !raw.includes('/usr/')) continue;
		urls.push(raw);
	}
	return Array.from(new Set(urls));
}

// Utility to hash password
async function hashPassword(password: string): Promise<string> {
	const myText = new TextEncoder().encode(password);
	const myDigest = await crypto.subtle.digest(
		{
			name: 'SHA-256',
		},
		myText
	);
	const hashArray = Array.from(new Uint8Array(myDigest));
	const hashHex = hashArray
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
	return hashHex;
}

function generateToken(): string {
	return crypto.randomUUID();
}

function hasControlCharacters(str: string): boolean {
	return /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(str);
}

function isVisuallyEmpty(str: string): boolean {
	if (!str) return true;
	const stripped = str.replace(/[\s\u200B-\u200F\uFEFF\u2028\u2029\u180E\u3164\u115F\u1160\x00-\x1F\x7F]+/g, '');
	return stripped.length === 0;
}

function hasInvisibleCharacters(str: string): boolean {
	return /[\u200B-\u200F\uFEFF\u2028\u2029\u180E\u3164\u115F\u1160]/.test(str);
}

function hasRestrictedKeywords(username: string): boolean {
	const restricted = ['管理', 'admin', 'sudo', 'test'];
	return restricted.some(keyword => username.toLowerCase().includes(keyword.toLowerCase()));
}

async function verifyTurnstile(token: string, ip: string, secretKey: string): Promise<boolean> {
	const formData = new FormData();
	formData.append('secret', secretKey);
	formData.append('response', token);
	formData.append('remoteip', ip);

	const url = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
	const result = await fetch(url, {
		body: formData,
		method: 'POST',
	});

	const outcome = await result.json() as any;
	return outcome.success;
}

/* ===================== WTModTool 版本发布：自动同步 ===================== */
const WTMOD_REPO = 'hutao6188/WTModTool';
const WTMOD_CATEGORY_NAME = 'WTModTool版本发布';
const WTMOD_STATE_KEY = 'wtmodtool_sync_state';
const WTMOD_POST_KEY = 'wtmodtool_post_id';

function escAll(v: any): string {
	return String(v == null ? '' : v)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#039;');
}

function cstTime(v: any): string {
	if (!v) return '';
	const d = new Date(String(v));
	if (isNaN(d.getTime())) return String(v);
	const t = new Date(d.getTime() + 8 * 3600 * 1000);
	const p = (x: number) => (x < 10 ? '0' + x : String(x));
	return t.getUTCFullYear() + '-' + p(t.getUTCMonth() + 1) + '-' + p(t.getUTCDate()) + ' ' + p(t.getUTCHours()) + ':' + p(t.getUTCMinutes());
}

async function ghGet(url: string): Promise<string | null> {
	try {
		const res: any = await fetch(url, {
			headers: { 'User-Agent': 'CForum-WTModTool-Sync', 'Accept': '*/*' },
			cf: { cacheTtl: 120, cacheEverything: true }
		} as any);
		if (!res || !res.ok) return null;
		return await res.text();
	} catch (e) {
		return null;
	}
}

async function readWtModLatest() {
	const info: any = { version: '', assetUrl: '', assetName: '', assetSize: 0, commitAt: '', commits: [], source: 'archive', readme: '' };

	// 1) 优先用 GitHub Release（若上游以后开始发 Release）
	const relText = await ghGet('https://api.github.com/repos/' + WTMOD_REPO + '/releases/latest');
	if (relText) {
		try {
			const rel: any = JSON.parse(relText);
			info.version = String(rel.tag_name || rel.name || '').trim();
			info.commitAt = rel.published_at || '';
			const assets = Array.isArray(rel.assets) ? rel.assets : [];
			const pick = assets.find((a: any) => /\.(zip|7z|rar|exe)$/i.test(String(a.name))) || assets[0];
			if (pick) {
				info.assetUrl = pick.browser_download_url;
				info.assetName = pick.name;
				info.assetSize = Number(pick.size || 0);
				info.source = 'release';
			}
		} catch (e) { /* ignore */ }
	}

	// 2) README（raw，不消耗 API 配额）：版本号 + 快速开始 / 功能列表
	const readme = await ghGet('https://raw.githubusercontent.com/' + WTMOD_REPO + '/main/README.md');
	if (readme) {
		info.readme = readme;
		if (!info.version) {
			const m = readme.match(/当前版本[:：]\s*\**\s*([vV]?[0-9][0-9A-Za-z.\-+]*)/);
			if (m) info.version = m[1];
		}
	}

	// 3) 最近提交（atom，不限流）
	const atom = await ghGet('https://github.com/' + WTMOD_REPO + '/commits/main.atom');
	if (atom) {
		const chunks = atom.split('<entry>').slice(1, 6);
		for (const c of chunks) {
			const t = (c.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
			const u = (c.match(/<updated>([^<]+)<\/updated>/) || [])[1] || '';
			const title = t.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
			if (title) info.commits.push({ title, at: u });
		}
		if (!info.commitAt && info.commits[0]) info.commitAt = info.commits[0].at;
	}

	// 4) 没有 Release 时，用仓库 main 分支压缩包作为下载文件
	if (!info.assetUrl) {
		info.assetUrl = 'https://github.com/' + WTMOD_REPO + '/archive/refs/heads/main.zip';
		info.assetName = 'WTModTool 源码包 (main.zip)';
		info.source = 'archive';
	}
	return info;
}

function mdSection(md: string, name: string): string {
	if (!md) return '';
	const re = new RegExp('##\\s*' + name + '[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|$)');
	const m = md.match(re);
	return m ? m[1] : '';
}

function mdBullets(sec: string, max: number): string[] {
	const out: string[] = [];
	for (const line of String(sec || '').split('\n')) {
		const t = line.trim();
		if (!/^[-*]\s+/.test(t)) continue;
		let v = t.replace(/^[-*]\s+/, '').replace(/\*\*/g, '').replace(/[。；;]$/, '').trim();
		if (!v) continue;
		const c = v.indexOf('：');
		if (c > 0) {
			let rest = v.slice(c + 1).trim();
			rest = rest.replace(/[（(][^）)]*[）)]/g, '').replace(/\s*\/\s*/g, '、').replace(/\s*\+\s*/g, ' + ').replace(/、+/g, '、').replace(/、$/, '').trim();
			if (rest.length > 34) rest = rest.slice(0, 34) + '…';
			v = v.slice(0, c) + '：' + rest;
		}
		out.push('· ' + v);
		if (out.length >= max) break;
	}
	return out;
}

function mdSteps(sec: string, max: number): string[] {
	const out: string[] = [];
	for (const line of String(sec || '').split('\n')) {
		const m = line.trim().match(/^\d+[.、]\s*(.+)$/);
		if (!m) continue;
		const v = m[1].replace(/\*\*/g, '').replace(/`/g, '').replace(/[。；;]$/, '').trim();
		if (v) out.push(v);
		if (out.length >= max) break;
	}
	return out;
}

function wtModPostBody(info: any): string {
	const md = String(info.readme || '');
	const blocks: string[] = [];

	blocks.push('WTModTool — 战争雷霆离线版（WOP）网页改模工具\n当前版本：' + (info.version || '未知'));

	let dl = '下载（解压即用）\n' + info.assetUrl;
	dl += '\n文件：' + (info.assetName || 'main.zip');
	if (info.assetSize) dl += '（' + (info.assetSize / 1048576).toFixed(1) + ' MB）';
	blocks.push(dl);

	let steps = mdSteps(mdSection(md, '快速开始'), 4);
	if (!steps.length) steps = [
		'解压发布包到任意目录',
		'双击 01_OPEN_PROGRAM.cmd（或 Program\\start_web.ps1）',
		'浏览器打开 127.0.0.1:8850',
		'改完点右上角「保存并安装到游戏」'
	];
	let st = '快速上手\n' + steps.map((t: string, i: number) => (i + 1) + '. ' + t).join('\n');
	if (info.source === 'archive') st += '\n\n解压后是一个 WTModTool-main 文件夹，进去双击 01_OPEN_PROGRAM.cmd 即可。';
	blocks.push(st);

	const feats = mdBullets(mdSection(md, '主要功能'), 6);
	if (feats.length) blocks.push('能改什么\n' + feats.join('\n'));

	blocks.push('安全提示\n所有改动先存在内存里，点「保存并安装到游戏」才会写入；装机前自动备份，改坏了在载具页一键还原。只改写离线单机文件，不涉及联机对战。');

	blocks.push('遇到问题\nQQ 群：1137325549（问题反馈）\n项目主页：https://github.com/' + WTMOD_REPO);

	blocks.push('本贴每 12 小时自动检查一次上游更新，发现新版会就地刷新上面的内容。最后检查：' + cstTime(new Date().toISOString()));
	return blocks.join('\n\n');
}

async function syncWtModTool(env: any) {
	const db = env.cforum_db;
	// 定时任务不经过 fetch，这里自行保证列存在
	for (const stmt of ['ALTER TABLE posts ADD COLUMN is_system INTEGER DEFAULT 0']) {
		try { await db.prepare(stmt).run(); } catch (e) { /* exists */ }
	}

	const info = await readWtModLatest();
	if (!info.version && !info.commitAt) return { ok: false, error: 'upstream unavailable' };

	const cat: any = await db.prepare('SELECT id, space FROM categories WHERE name = ?').bind(WTMOD_CATEGORY_NAME).first();
	if (!cat) return { ok: false, error: 'category not found: ' + WTMOD_CATEGORY_NAME };

	// 系统帖作者：优先管理员，退回首个小 id 用户（满足外键）
	const au: any = await db.prepare("SELECT id FROM users ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, id ASC LIMIT 1").first();
	const sysAuthorId = au ? Number(au.id) : 0;
	if (!sysAuthorId) return { ok: false, error: 'no user available for system post' };

	const prevRow: any = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(WTMOD_STATE_KEY).first();
	let prev: any = {};
	try { prev = prevRow && prevRow.value ? JSON.parse(prevRow.value) : {}; } catch (e) { prev = {}; }

	const body = escAll(wtModPostBody(info));
	const title = 'WTModTool 最新版下载（自动同步）';

	const pidRow: any = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(WTMOD_POST_KEY).first();
	let postId = pidRow ? Number(pidRow.value) : 0;
	if (postId) {
		const exist: any = await db.prepare('SELECT id FROM posts WHERE id = ?').bind(postId).first();
		if (!exist) postId = 0;
	}
	if (!postId) {
		const found: any = await db.prepare('SELECT id FROM posts WHERE is_system = 1 AND category_id = ? ORDER BY id DESC LIMIT 1').bind(cat.id).first();
		if (found) postId = Number(found.id);
	}

	let action = 'unchanged';
	if (!postId) {
		const ins: any = await db.prepare(
			'INSERT INTO posts (author_id, title, content, category_id, is_pinned, is_system, space) VALUES (?, ?, ?, ?, 1, 1, ?)'
		).bind(sysAuthorId, title, body, cat.id, cat.space || 'wt').run();
		postId = Number(ins && ins.meta && ins.meta.last_row_id) || 0;
		action = 'created';
	} else {
		if (!info.version) {
			action = 'skipped';
		} else {
			const logged = !prev.version
				|| prev.version !== info.version
				|| prev.assetUrl !== info.assetUrl
				|| (info.source === 'release' && prev.commitAt !== info.commitAt);
			await db.prepare('UPDATE posts SET title = ?, content = ?, category_id = ?, is_pinned = 1, is_system = 1, space = ? WHERE id = ?')
				.bind(title, body, cat.id, cat.space || 'wt', postId).run();
			action = logged ? 'updated' : 'touched';
		}
	}

	if (postId) {
		await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind(WTMOD_POST_KEY, String(postId)).run();
	}

	if (postId && (action === 'created' || action === 'updated')) {
		const note = escAll('已同步 ' + (info.version || '最新版') + (info.commitAt ? '（' + cstTime(info.commitAt) + '）' : ''));
		await db.prepare('INSERT INTO comments (post_id, author_id, content) VALUES (?, ?, ?)').bind(postId, sysAuthorId, note).run();
		await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
			.bind(WTMOD_STATE_KEY, JSON.stringify({ version: info.version, assetUrl: info.assetUrl, commitAt: info.commitAt })).run();
	}

	return { ok: true, action, postId, version: info.version, source: info.source, assetUrl: info.assetUrl };
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const method = request.method;

		// Helper function to get base URL
		const getBaseUrl = () => {
			// Priority: 1. Env var 2. X-Original-URL header (from Pages Functions) 3. Request origin
			if (env.BASE_URL) {
				console.log(`✅ Using BASE_URL from env: ${env.BASE_URL}`);
				return env.BASE_URL;
			}
			
			const xOriginalUrl = request.headers.get('X-Original-URL');
			if (xOriginalUrl) {
				console.log(`✅ Using X-Original-URL from Pages Functions: ${xOriginalUrl}`);
				return xOriginalUrl;
			}
			
			console.warn(`⚠️ BASE_URL not configured and no X-Original-URL header, falling back to request origin: ${url.origin}`);
			return url.origin;
		};

		// CORS headers helper
		const corsHeaders = {
			'Access-Control-Allow-Origin': '*',
			'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS, DELETE, PUT',
			'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Timestamp, X-Nonce',
		};

		// Handle OPTIONS (CORS preflight)
		if (method === 'OPTIONS') {
			return new Response(null, {
				headers: corsHeaders,
			});
		}

		// Helper to return JSON response with CORS
		const jsonResponse = (data: any, status = 200, extraHeaders: Record<string, string> = {}) => {
			return Response.json(data, {
				status,
				headers: { ...corsHeaders, ...extraHeaders },
			});
		};

		// Serve R2 objects through Worker when using bucket binding
		if (url.pathname.startsWith('/r2/') && (method === 'GET' || method === 'HEAD')) {
			const bucket = (env as any).BUCKET as R2Bucket | undefined;
			if (!bucket) return new Response('R2 bucket not configured', { status: 404 });
			const key = decodeURIComponent(url.pathname.slice('/r2/'.length));
			if (!key) return new Response('Not Found', { status: 404 });
			// Never expose database dumps: /r2/ is public and backup names are guessable.
			if (key.startsWith('backups/')) return new Response('Not Found', { status: 404 });
			const object = await bucket.get(key);
			if (!object) return new Response('Not Found', { status: 404 });
			const headers = new Headers();
			object.writeHttpMetadata(headers);
			if (object.httpEtag) headers.set('etag', object.httpEtag);
			headers.set('Cache-Control', 'public, max-age=3600');
			// Uploaded files are public: never let html/svg/js execute script on our own origin.
			const servedType = (headers.get('Content-Type') || '').toLowerCase();
			// SVG can carry <script>: never serve it inline even though it starts with "image/".
			// Everything else unknown still falls back to the download path below.
			const isSvg = servedType.includes('svg') || /\.svgz?$/i.test(key);
			const inlineSafe = (!isSvg && servedType.startsWith('image/')) || (!servedType && /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(key));
			headers.set('X-Content-Type-Options', 'nosniff');
			if (!inlineSafe) {
				headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
			}
			const downloadName = url.searchParams.get('download');
			if (downloadName) {
				headers.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
			} else if (!inlineSafe) {
				// Everything that is not an image is delivered as a download.
				headers.set('Content-Disposition', 'attachment');
			}
			return new Response(method === 'HEAD' ? null : object.body, { headers });
		}

		// 分区列迁移（幂等）。注意：posts 表已存在时 ensureSchema 会提前 return，
		// 所以迁移必须独立于“建表”流程单独执行。
		const ensureZoneColumns = async () => {
			if (schemaColsReady) return;
			for (const stmt of [
				`ALTER TABLE posts ADD COLUMN space TEXT NOT NULL DEFAULT 'study'`,
				`ALTER TABLE categories ADD COLUMN space TEXT NOT NULL DEFAULT 'study'`,
				`ALTER TABLE posts ADD COLUMN is_system INTEGER DEFAULT 0`,
				`ALTER TABLE users ADD COLUMN study_access INTEGER NOT NULL DEFAULT 1`
			]) {
				try { await env.cforum_db.prepare(stmt).run(); } catch (e) { /* duplicate column */ }
			}
			try {
				const zoneInit = await env.cforum_db.prepare("SELECT value FROM settings WHERE key = 'zone_init'").first();
				if (!zoneInit) {
					// 只在首次初始化时回填，之后由管理员在后台自主调整
					await env.cforum_db.prepare(
						`UPDATE categories SET space = 'wt' WHERE space = 'study' AND (name LIKE '%wop%' OR name LIKE '%WOP%' OR name LIKE '%战争%' OR name LIKE '%战雷%' OR name LIKE '%MOD%' OR name LIKE '%mod%' OR name LIKE '%模组%')`
					).run();
					await env.cforum_db.prepare(
						`UPDATE posts SET space = (SELECT c.space FROM categories c WHERE c.id = posts.category_id) WHERE category_id IS NOT NULL AND EXISTS (SELECT 1 FROM categories c WHERE c.id = posts.category_id AND c.space <> posts.space)`
					).run();
					await env.cforum_db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('zone_init', '1')").run();
				}
			} catch (e) { /* settings 表可能还不存在，建表后还会再调一次 */ }
			schemaColsReady = true;
		};

		// Ensure the database schema exists before anything else.
		const ensureSchema = async () => {
			if (schemaReady) return;
			try {
				await env.cforum_db.prepare('SELECT 1 FROM posts LIMIT 1').first();
				await ensureZoneColumns();
				schemaReady = true;
				return;
			} catch (err: any) {
				console.warn('Database schema missing, initializing', err);
			}

			// using prepare().run() instead of exec ensures each statement is committed
			const stmts = [
				`CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL,
  password TEXT NOT NULL,
  role TEXT DEFAULT 'user',
  study_access INTEGER NOT NULL DEFAULT 0,
  verified INTEGER DEFAULT 0,
  verification_token TEXT,
  totp_secret TEXT,
  totp_enabled INTEGER DEFAULT 0,
  reset_token TEXT,
  reset_token_expires INTEGER,
  pending_email TEXT,
  email_change_token TEXT,
  avatar_url TEXT,
  nickname TEXT,
  email_notifications INTEGER DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);`,
				`CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);`,
				`CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  category_id INTEGER,
  is_pinned INTEGER DEFAULT 0,
  view_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (author_id) REFERENCES users(id),
  FOREIGN KEY (category_id) REFERENCES categories(id)
);`,
				`CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  parent_id INTEGER,
  author_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (post_id) REFERENCES posts(id),
  FOREIGN KEY (parent_id) REFERENCES comments(id),
  FOREIGN KEY (author_id) REFERENCES users(id)
);`,
				`CREATE TABLE IF NOT EXISTS likes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(post_id, user_id),
  FOREIGN KEY (post_id) REFERENCES posts(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
);`,
				`CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);`,
				`CREATE TABLE IF NOT EXISTS nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);`,
				`CREATE TABLE IF NOT EXISTS sessions (
  jti TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);`,
				`CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  details TEXT,
  ip_address TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);`,
				`INSERT OR IGNORE INTO settings (key, value) VALUES ('turnstile_enabled', '0');`,
				`INSERT OR IGNORE INTO users (email, username, password, role, verified, nickname) VALUES 
('admin@adysec.com', 'Admin', 'e86f78a8a3caf0b60d8e74e5942aa6d86dc150cd3c03338aef25b7d2d7e3acc7', 'admin', 1, 'System Admin');`
			];
			for (const stmt of stmts) {
				try {
					await env.cforum_db.prepare(stmt).run();
				} catch (e) {
					console.error('Error running schema statement', e, stmt);
				}
			}
			await ensureZoneColumns();
			// verify posts table exists now
			try {
				await env.cforum_db.prepare('SELECT 1 FROM posts LIMIT 1').first();
				schemaReady = true;
			} catch (e) {
				console.error('Failed to verify posts table after init', e);
			}
		};

		// perform initialization before security setup
		await ensureSchema();

		let security: Security;
		try {
			security = new Security(env);
		} catch (e) {
			console.error('Security initialization failed:', e);
			return Response.json(
				{ error: 'Server misconfigured' },
				{ status: 500, headers: corsHeaders }
			);
		}

		// authentication helper - throws on failure
		const authenticateDetail = async (req: Request) => {
			const authHeader = req.headers.get('Authorization');
			const bearer = (authHeader && authHeader.startsWith('Bearer ')) ? authHeader.slice(7).trim() : '';
			const detail = await security.verifyDetailed(bearer);
			if (!detail.ok || !detail.user) {
				const err: any = new Error('Unauthorized');
				err.code = detail.code || 'UNAUTHORIZED';
				throw err;
			}
			return detail;
		};
		const authenticate = async (req: Request) => (await authenticateDetail(req)).user;

		// 分区访问控制：仅管理员或经管理员单独开启 study_access 的用户可访问「学习交流」；其余（含新注册用户与访客）只能看「战争雷霆 MOD」
		const userCanStudy = async (u: any): Promise<boolean> => {
			if (!u) return false;
			if (u.role === 'admin') return true;
			if (u.study_access !== undefined && u.study_access !== null) return Number(u.study_access) !== 0;
			try {
				const row: any = await env.cforum_db.prepare('SELECT study_access FROM users WHERE id = ?').bind(u.id).first();
				return row ? Number(row.study_access) !== 0 : false;
			} catch (e) { return false; }
		};
		const optionalAuthUser = async (request: Request): Promise<any | null> => {
			const authHeader = request.headers.get('Authorization');
			const bearer = (authHeader && authHeader.startsWith('Bearer ')) ? authHeader.slice(7).trim() : '';
			if (!bearer) return null;
			try {
				const detail = await security.verifyDetailed(bearer);
				if (!detail.ok || !detail.user) return null;
				if (detail.profile) {
					(detail.user as any).study_access = detail.profile.study_access;
					(detail.user as any).username = detail.profile.username;
					(detail.user as any).avatar_url = detail.profile.avatar_url;
				}
				return detail.user;
			} catch (e) { return null; }
		};
		const zoneDeniedResponse = () => jsonResponse({ error: '你暂时没有「学习交流」分区的访问权限，请联系管理员开通', code: 'ZONE_FORBIDDEN' }, 403);

		// Helper to handle errors
		const handleError = (e: any) => {
			const errString = String(e);
			if (errString.includes('Unauthorized') || errString.includes('Invalid Token')) {
				return jsonResponse({ error: 'Unauthorized', code: (e && e.code) ? String(e.code) : 'UNAUTHORIZED' }, 401);
			}
			return jsonResponse({ error: errString }, 500);
		};


		// GET /api/auth/check - 诊断当前登录态（始终 200，便于前端判断是过期还是别的问题）
		if (url.pathname === '/api/auth/check' && method === 'GET') {
			const authHeader = request.headers.get('Authorization');
			const bearer = (authHeader && authHeader.startsWith('Bearer ')) ? authHeader.slice(7).trim() : '';
			const detail = await security.verifyDetailed(bearer);
			return jsonResponse({
				ok: !!detail.ok,
				code: detail.ok ? 'OK' : (detail.code || 'UNAUTHORIZED'),
				user: detail.ok && detail.user ? { id: detail.user.id, email: detail.user.email, role: detail.user.role } : null,
				exp: detail.exp || 0,
				server_time: Math.floor(Date.now() / 1000)
			});
		}

		// GET /api/auth/me —— 返回当前登录用户最新资料与分区权限（管理员调整权限后刷新即可生效）
		if (url.pathname === '/api/auth/me' && method === 'GET') {
			try {
				const detail = await authenticateDetail(request);
				const row: any = detail.profile || await env.cforum_db.prepare(
					'SELECT id, email, username, avatar_url, role, totp_enabled, email_notifications, study_access FROM users WHERE id = ?'
				).bind(detail.user.id).first();
				if (!row) return jsonResponse({ error: 'User not found' }, 404);
				const role = row.role || 'user';
				return jsonResponse({
					user: {
						id: row.id,
						email: row.email,
						username: row.username,
						avatar_url: row.avatar_url,
						role,
						study_access: (role === 'admin' || Number(row.study_access) !== 0) ? 1 : 0,
						totp_enabled: !!row.totp_enabled,
						email_notifications: row.email_notifications === 1
					}
				});
			} catch (e) {
				return handleError(e);
			}
		}

        const publicPaths = [
            '/api/config', '/api/login', '/api/register', '/api/verify', 
            '/api/auth/forgot-password', '/api/auth/reset-password', '/api/verify-email-change',
             // Static/Public GETs
            '/api/posts', '/api/categories', '/api/users', '/api/spaces' 
        ];
        
        // Relax check for public GETs that don't need nonce
        const isPublicGet = method === 'GET' && (
            publicPaths.includes(url.pathname) || 
            url.pathname.match(/^\/api\/posts\/\d+$/) || 
            url.pathname.match(/^\/api\/posts\/\d+\/comments$/)
        );

        // However, user specifically asked for "Replay protection for sensitive operations".
        // We will apply strict checks for mutation methods (POST, PUT, DELETE)
        /*if (['POST', 'PUT', 'DELETE'].includes(method)) {
             const validation = await security.validateRequest(request);
             if (!validation.valid) {
                 return jsonResponse({ error: validation.error || 'Security check failed' }, 400);
             }
        }*/

		// GET /api/config
		if (url.pathname === '/api/config' && method === 'GET') {
			try {
				const setting = await env.cforum_db.prepare("SELECT value FROM settings WHERE key = 'turnstile_enabled'").first<DBSetting>();
				
				// 只有数据库设置为启用，且两个环境变量都配置时，才启用 Turnstile
				const dbEnabled = setting ? setting.value === '1' : false;
				const siteKey = (env as any).TURNSTILE_SITE_KEY || '';
				const secretKey = (env as any).TURNSTILE_SECRET_KEY || '';
				const forcedOff = String((env as any).TURNSTILE_ENABLED || '').toLowerCase() === 'false';
				const turnstileFullyConfigured = !forcedOff && !!(dbEnabled && siteKey && secretKey);
				
				return jsonResponse({
					turnstile_enabled: turnstileFullyConfigured,
					turnstile_site_key: siteKey,
					jwt_secret_configured: !!env.JWT_SECRET && String(env.JWT_SECRET).length >= 32
				}, 200, { 'Cache-Control': 'public, max-age=15, stale-while-revalidate=60' });
			} catch (e) {
				return handleError(e);
			}
		}

		// GET /api/admin/settings
		if (url.pathname === '/api/admin/settings' && method === 'GET') {
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const settings = await env.cforum_db.prepare("SELECT key, value FROM settings").all();
				const config: any = {
					turnstile_enabled: false,
					notify_on_user_delete: false,
					notify_on_username_change: false,
					notify_on_avatar_change: false,
					notify_on_manual_verify: false
				};
				
				if (settings.results) {
					for (const row of settings.results) {
						config[row.key as string] = row.value === '1';
					}
				}
				
				return jsonResponse(config);
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/admin/settings
		if (url.pathname === '/api/admin/settings' && method === 'POST') {
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const body = await request.json() as any;
				const { turnstile_enabled, notify_on_user_delete, notify_on_username_change, notify_on_avatar_change, notify_on_manual_verify } = body;
				
				const stmt = env.cforum_db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)");
				const batch = [];

				if (turnstile_enabled !== undefined) batch.push(stmt.bind('turnstile_enabled', turnstile_enabled ? '1' : '0'));
				if (notify_on_user_delete !== undefined) batch.push(stmt.bind('notify_on_user_delete', notify_on_user_delete ? '1' : '0'));
				if (notify_on_username_change !== undefined) batch.push(stmt.bind('notify_on_username_change', notify_on_username_change ? '1' : '0'));
				if (notify_on_avatar_change !== undefined) batch.push(stmt.bind('notify_on_avatar_change', notify_on_avatar_change ? '1' : '0'));
				if (notify_on_manual_verify !== undefined) batch.push(stmt.bind('notify_on_manual_verify', notify_on_manual_verify ? '1' : '0'));
				
				if (batch.length > 0) await env.cforum_db.batch(batch);

				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}
		
		// Helper to check Turnstile if enabled
		const checkTurnstile = async (reqBody: any, ip: string) => {
			const setting = await env.cforum_db.prepare("SELECT value FROM settings WHERE key = 'turnstile_enabled'").first<DBSetting>();
			// 只有数据库启用且两个环境变量都配置时才要求验证（与前端逻辑一致）
			const dbEnabled = setting && setting.value === '1';
			const siteKey = (env as any).TURNSTILE_SITE_KEY;
			const secretKey = (env as any).TURNSTILE_SECRET_KEY;
			const forcedOff = String((env as any).TURNSTILE_ENABLED || '').toLowerCase() === 'false';
			const fullyConfigured = !forcedOff && dbEnabled && siteKey && secretKey;
			
			if (fullyConfigured) {
				const token = reqBody['cf-turnstile-response'];
				if (!token) return false;
				return await verifyTurnstile(token, ip, secretKey);
			}
			return true;
		};

		// POST /api/upload (Image Upload)
		if (url.pathname === '/api/upload' && method === 'POST') {
			try {
				const user = await authenticate(request);
				
				const formData = await request.formData();
				const file = formData.get('file');
				const userId = user.id.toString(); // Use verified user ID
				const postId = formData.get('post_id') || 'general';
				const type = formData.get('type') || 'post';

				if (!file || !(file instanceof File)) {
					return jsonResponse({ error: 'No file uploaded' }, 400);
				}

				const isImage = (file.type || '').startsWith('image/');
				// Images stay small (inline preview); every other file is accepted as an attachment.
				const MAX_IMAGE_SIZE = 2 * 1024 * 1024;
				const MAX_FILE_SIZE = 50 * 1024 * 1024;
				const maxAllowedSize = isImage ? MAX_IMAGE_SIZE : MAX_FILE_SIZE;
				if (file.size > maxAllowedSize) {
					return jsonResponse(
						{ error: isImage ? 'Image too large (Max 2MB)' : 'File size too large (Max 50MB)' },
						413
					);
				}

				// Per-account storage quota: the R2 free tier is 10GB for the whole site.
				const USER_STORAGE_QUOTA = 300 * 1024 * 1024;
				if ((env as any).BUCKET) {
					const usedBytes = await getUserStorageBytes(env as unknown as S3Env, userId);
					if (usedBytes + file.size > USER_STORAGE_QUOTA) {
						const mb = (n: number) => (n / 1024 / 1024).toFixed(1) + 'MB';
						console.warn(`[Quota] user ${userId} over limit: ${usedBytes} + ${file.size}`);
						return jsonResponse({
							error: `存储空间不足：已用 ${mb(usedBytes)}，上限 ${mb(USER_STORAGE_QUOTA)}。请先删除一些旧帖子或附件。`,
							used: usedBytes,
							quota: USER_STORAGE_QUOTA
						}, 413);
					}
				}
				const imageKey = await uploadImage(env as unknown as S3Env, file, userId, postId.toString(), type as 'post' | 'avatar');
			const publicBase = (env as any).BUCKET ? `${getBaseUrl()}/r2` : undefined;
			const imageUrl = getPublicUrl(env as unknown as S3Env, imageKey, publicBase);
				return jsonResponse({
					success: true,
					url: imageUrl,
					name: file.name || '',
					size: file.size,
					mime: file.type || '',
					is_image: isImage
				});
			} catch (e) {
				console.error('Upload error:', e);
				return handleError(e); // 401/403 will be caught here if auth fails
			}
		}

		// POST /api/suggest (board suggestion -> owner mailbox)
		if (url.pathname === '/api/suggest' && method === 'POST') {
			try {
				const body = await request.json() as any;
				const ip = request.headers.get('CF-Connecting-IP') || '127.0.0.1';
				// 提建议不再要求人机验证（仅注册/登录/找回密码保留）

				const content = String(body?.content || '').trim();
				const contact = String(body?.contact || '').trim().slice(0, 120);
				const sourcePage = String(body?.page || '').trim().slice(0, 200);

				if (content.length < 4) return jsonResponse({ error: '内容太短，请多写几个字' }, 400);
				if (content.length > 2000) return jsonResponse({ error: '内容过长（最多 2000 字）' }, 400);

				await ensureMessagesTable(env.cforum_db);

				const recent = await env.cforum_db
					.prepare("SELECT id FROM messages WHERE ip = ? AND created_at > datetime('now', '-30 seconds') LIMIT 1")
					.bind(ip)
					.first();
				if (recent) return jsonResponse({ error: '发送太频繁，请稍后再试' }, 429);

				// Deliver into the admins' in-site inbox.
				const admins = await env.cforum_db.prepare("SELECT id FROM users WHERE role = 'admin'").all<any>();
				const targets = (admins.results || [])
					.map((row: any) => Number(row.id))
					.filter((id: number) => Number.isFinite(id));
				if (!targets.length) return jsonResponse({ error: '站点还没有管理员账号，暂时无法接收建议' }, 503);

				const title = `版块建议：${content.slice(0, 20).replace(/\s+/g, ' ')}`;
				await env.cforum_db.batch(
					targets.map((uid: number) =>
						env.cforum_db
							.prepare(
								'INSERT INTO messages (to_user_id, from_user_id, from_name, kind, title, content, contact, ip) VALUES (?, NULL, ?, ?, ?, ?, ?, ?)'
							)
							.bind(uid, '匿名访客', 'suggest', title, content, contact || null, ip)
					)
				);

				return jsonResponse({ success: true, delivered: targets.length });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/contact/owner (logged-in user sends an email to the site owner)
		if (url.pathname === '/api/contact/owner' && method === 'POST') {
			try {
				const userPayload = await authenticate(request);
				const user = await env.cforum_db
					.prepare('SELECT id, username FROM users WHERE id = ?')
					.bind(userPayload.id)
					.first<{ id: number; username?: string }>();
				if (!user) return jsonResponse({ error: '账号不存在，请重新登录' }, 401);

				const body = await request.json() as any;
				const rawSubject = String(body?.subject || '').trim();
				if (rawSubject.length > 80) return jsonResponse({ error: '标题最多 80 字' }, 400);
				const subject = rawSubject.replace(/[\r\n]+/g, ' ');
				const content = String(body?.content || '').trim();
				if (isVisuallyEmpty(content) || content.length < 4) return jsonResponse({ error: '内容太短，请多写几个字' }, 400);
				if (content.length > 3000) return jsonResponse({ error: '内容最多 3000 字' }, 400);
				if (hasControlCharacters(subject) || hasControlCharacters(content)) return jsonResponse({ error: '内容包含不支持的字符' }, 400);

				await ensureMessagesTable(env.cforum_db);
				const ip = request.headers.get('CF-Connecting-IP') || '127.0.0.1';
				const recent = await env.cforum_db
					.prepare("SELECT id FROM messages WHERE from_user_id = ? AND kind = 'owner_mail' AND created_at > datetime('now', '-30 seconds') LIMIT 1")
					.bind(user.id)
					.first();
				if (recent) return jsonResponse({ error: '发送太频繁，请稍后再试' }, 429);

				// Resolve owner recipients: OWNER_EMAIL env override, otherwise all admin account emails, then SMTP sender fallback.
				const isEmail = (v: any) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(String(v || '').trim());
				const recipients: string[] = [];
				const pushRecipient = (v: any) => {
					const str = String(v || '');
					const m = str.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
					const e = m ? m[0] : '';
					if (!e || !isEmail(e)) return;
					if (!recipients.some(r => r.toLowerCase() === e.toLowerCase())) recipients.push(e);
				};
				const ownerEnv = (env as any).OWNER_EMAIL;
				if (ownerEnv) {
					String(ownerEnv).split(/[,;\s]+/).forEach(pushRecipient);
				} else {
					const admins = await env.cforum_db
						.prepare("SELECT id, email FROM users WHERE role = 'admin' ORDER BY id ASC")
						.all<any>();
					for (const a of ((admins.results || []) as any[])) pushRecipient(a.email);
				}
				if (!recipients.length) {
					pushRecipient((env as any).SMTP_FROM);
					pushRecipient((env as any).SMTP_USER);
				}
				if (!recipients.length) return jsonResponse({ error: '站点还没有配置站长邮箱，暂时无法发送' }, 503);

				const senderName = String(user.username || ('用户 #' + user.id));
				const paragraphs = escAll(content).split(/\r?\n/)
					.map(line => line.trim() ? `<p>${line}</p>` : '<p style="height:8px"></p>')
					.join('');
				const emailSubject = `[私信站长] ${subject || ('来自 ' + senderName)}`;
				const emailHtml = `
					<h1>${escAll(subject || '私信站长')}</h1>
					<p>站长，你好：</p>
					<p>站内用户 <strong>${escAll(senderName)}</strong>（ID ${Number(user.id)}）通过「私信站长」发来一条消息，对方账号邮箱已隐藏：</p>
					${paragraphs}
					<p style="color:#888;font-size:12px;margin-top:20px">发送时间：${escAll(cstTime(new Date().toISOString()))}<br>可在站内管理员信箱查看该私信，或到管理后台搜索用户名回复。<br>${escAll(getBaseUrl())}</p>
				`;

				let sent = 0;
				for (const to of recipients) {
					try {
						await sendEmail(to, emailSubject, emailHtml, env);
						sent++;
					} catch (err) {
						console.error('[Owner mail] send failed', err);
					}
				}
				if (!sent) return jsonResponse({ error: '邮件发送失败，请稍后重试' }, 502);

				try {
					const admins = await env.cforum_db.prepare("SELECT id FROM users WHERE role = 'admin'").all<any>();
					const targets = ((admins.results || []) as any[])
						.map((row: any) => Number(row.id))
						.filter((id: number) => Number.isFinite(id));
					if (targets.length) {
						const inboxTitle = ('私信站长｜' + senderName + '：' + (subject || content.slice(0, 20).replace(/\s+/g, ' '))).slice(0, 120);
						await env.cforum_db.batch(
							targets.map((uid: number) =>
								env.cforum_db
									.prepare(
										'INSERT INTO messages (to_user_id, from_user_id, from_name, kind, title, content, contact, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
									)
									.bind(uid, user.id, senderName, 'owner_mail', inboxTitle, content, null, ip)
							)
						);
					}
				} catch (inboxErr) {
					console.error('[Owner mail] inbox insert failed', inboxErr);
				}

				await security.logAudit(user.id, 'SEND_OWNER_MAIL', 'user', String(user.id), { subject, delivered: sent }, request);
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// --- IN-SITE MESSAGES ---

		if (url.pathname === '/api/messages/unread' && method === 'GET') {
			try {
				const user = await authenticate(request);
				await ensureMessagesTable(env.cforum_db);
				const row = await env.cforum_db
					.prepare('SELECT COUNT(*) AS c FROM messages WHERE to_user_id = ? AND is_read = 0')
					.bind(user.id)
					.first<any>();
				return jsonResponse({ count: Number(row?.c || 0) });
			} catch (e) {
				return jsonResponse({ count: 0 });
			}
		}

		if (url.pathname === '/api/messages/read-all' && method === 'POST') {
			try {
				const user = await authenticate(request);
				await ensureMessagesTable(env.cforum_db);
				await env.cforum_db
					.prepare('UPDATE messages SET is_read = 1 WHERE to_user_id = ? AND is_read = 0')
					.bind(user.id)
					.run();
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		if (url.pathname === '/api/messages' && method === 'GET') {
			try {
				const user = await authenticate(request);
				await ensureMessagesTable(env.cforum_db);
				const rows = await env.cforum_db
					.prepare('SELECT * FROM messages WHERE to_user_id = ? ORDER BY id DESC LIMIT 100')
					.bind(user.id)
					.all<any>();
				return jsonResponse(rows.results || []);
			} catch (e) {
				return handleError(e);
			}
		}

		const messageReadMatch = url.pathname.match(/^\/api\/messages\/(\d+)\/read$/);
		if (messageReadMatch && method === 'POST') {
			try {
				const user = await authenticate(request);
				await env.cforum_db
					.prepare('UPDATE messages SET is_read = 1 WHERE id = ? AND to_user_id = ?')
					.bind(messageReadMatch[1], user.id)
					.run();
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		const messageDeleteMatch = url.pathname.match(/^\/api\/messages\/(\d+)$/);
		if (messageDeleteMatch && method === 'DELETE') {
			try {
				const user = await authenticate(request);
				await env.cforum_db
					.prepare('DELETE FROM messages WHERE id = ? AND to_user_id = ?')
					.bind(messageDeleteMatch[1], user.id)
					.run();
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// --- AUTH ROUTES ---

		// POST /api/login
		if (url.pathname === '/api/login' && method === 'POST') {
			try {
				const body = await request.json() as any;
				
				// Turnstile Check
				const ip = request.headers.get('CF-Connecting-IP') || '127.0.0.1';
				if (!(await checkTurnstile(body, ip))) {
					return jsonResponse({ error: 'Turnstile verification failed' }, 403);
				}

				const { email, password, totp_code } = body;
				if (!email || !password) {
					return jsonResponse({ error: 'Missing email or password' }, 400);
				}

				const user = await env.cforum_db
					.prepare('SELECT * FROM users WHERE email = ?')
					.bind(email)
					.first<DBUser>();
				if (!user) {
					return jsonResponse({ error: 'Username or Password Error' }, 401);
				}


				const passwordHash = await hashPassword(password);
				if (user.password !== passwordHash) {
					return jsonResponse({ error: 'Username or Password Error' }, 401);
				}

				// TOTP Check
				if (user.totp_enabled) {
					if (!totp_code) {
						return jsonResponse({ error: 'TOTP_REQUIRED' }, 403);
					}
					if (!user.totp_secret) {
						return jsonResponse({ error: 'TOTP not configured' }, 500);
					}

					const totp = new OTPAuth.TOTP({
						algorithm: 'SHA1',
						digits: 6,
						period: 30,
						secret: OTPAuth.Secret.fromBase32(String(user.totp_secret)),
					});

					const delta = totp.validate({ token: totp_code, window: 1 });
					if (delta === null) {
						return jsonResponse({ error: 'Invalid TOTP code' }, 401);
					}
				}

				const { token, jti, expiresAt } = await security.generateToken({
					id: user.id,
					role: user.role || 'user',
					email: user.email
				});

				await env.cforum_db.prepare('INSERT INTO sessions (jti, user_id, expires_at) VALUES (?, ?, ?)').bind(jti, user.id, expiresAt).run();
				await security.logAudit(user.id, 'LOGIN', 'user', String(user.id), { email }, request);

				return jsonResponse({
					token,
					user: {
						id: user.id,
						email: user.email,
						username: user.username,
						avatar_url: user.avatar_url,
						role: user.role || 'user',
						study_access: ((user.role || 'user') === 'admin' || Number((user as any).study_access) !== 0) ? 1 : 0,
						totp_enabled: !!user.totp_enabled,
						email_notifications: user.email_notifications === 1
					}
				});
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/user/profile
		if (url.pathname === '/api/user/profile' && method === 'POST') {
			try {
				const userPayload = await authenticate(request);
				const body = await request.json() as any;
				const { username, avatar_url, email_notifications } = body;
				
				const user_id = userPayload.id;

				if (username) {
					if (username.length > 20) return jsonResponse({ error: 'Username too long (Max 20 chars)' }, 400);
					if (isVisuallyEmpty(username)) return jsonResponse({ error: 'Username cannot be empty' }, 400);
					if (hasInvisibleCharacters(username)) return jsonResponse({ error: 'Username contains invalid invisible characters' }, 400);
					if (hasControlCharacters(username)) return jsonResponse({ error: 'Username contains invalid control characters' }, 400);
					if (hasRestrictedKeywords(username)) return jsonResponse({ error: 'Username contains restricted keywords' }, 400);
					
					// Check Uniqueness
					const existingUser = await env.cforum_db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').bind(username, user_id).first<{id:number}>();
					if (existingUser) {
						return jsonResponse({ error: 'Username already taken' }, 409);
					}
				}

				// Fetch current user
				const currentUser = await env.cforum_db.prepare('SELECT * FROM users WHERE id = ?').bind(user_id).first<DBUser>();
			if (!currentUser) return jsonResponse({ error: 'User not found' }, 404);
				if (!currentUser) return jsonResponse({ error: 'User not found' }, 404);

				let newUsername = currentUser.username;
				if (username !== undefined) {
					newUsername = username;
				}

				let newAvatarUrl = currentUser.avatar_url;
				if (avatar_url !== undefined) {
					if (avatar_url === '' || avatar_url === null) {
						// Generate Identicon
						newAvatarUrl = await generateIdenticon(String(user_id));
					} else {
						if (avatar_url.length > 500) return jsonResponse({ error: 'Avatar URL too long (Max 500 chars)' }, 400);
						if (!/^https?:\/\//i.test(avatar_url) && !avatar_url.startsWith('data:image/svg+xml')) return jsonResponse({ error: 'Invalid Avatar URL (Must start with http:// or https://)' }, 400);
						newAvatarUrl = avatar_url;
					}
				}

				let newEmailNotif = currentUser.email_notifications;
				if (email_notifications !== undefined) {
					newEmailNotif = email_notifications ? 1 : 0;
				}

				await env.cforum_db.prepare('UPDATE users SET username = ?, avatar_url = ?, email_notifications = ? WHERE id = ?')
					.bind(newUsername, newAvatarUrl, newEmailNotif, user_id).run();

			const user = await env.cforum_db.prepare('SELECT * FROM users WHERE id = ?').bind(user_id).first<DBUser>();
			if (!user) return jsonResponse({ error: 'User not found' }, 404);
				return jsonResponse({
					success: true,
					user: {
						id: user.id,
						email: user.email,
						username: user.username,
						avatar_url: user.avatar_url,
						role: user.role || 'user',
						study_access: ((user.role || 'user') === 'admin' || Number((user as any).study_access) !== 0) ? 1 : 0,
						totp_enabled: !!user.totp_enabled,
						email_notifications: user.email_notifications === 1
					}
				});
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/user/delete
		if (url.pathname === '/api/user/delete' && method === 'POST') {
			try {
				const userPayload = await authenticate(request);
				const body = await request.json() as any;
				const { password, totp_code } = body;
				
				if (!password) return jsonResponse({ error: 'Missing credentials' }, 400);

				const user_id = userPayload.id;

				const user = await env.cforum_db.prepare('SELECT * FROM users WHERE id = ?').bind(user_id).first<DBUser>();
				if (!user) return jsonResponse({ error: 'User not found' }, 404);

				// Verify Password (Double check for sensitive delete op)
				const passwordHash = await hashPassword(password);
				if (user.password !== passwordHash) {
					return jsonResponse({ error: 'Invalid password' }, 401);
				}

				// Verify TOTP if enabled
				if (user.totp_enabled) {
					if (!totp_code) return jsonResponse({ error: 'TOTP_REQUIRED' }, 403);
					if (!user.totp_secret) return jsonResponse({ error: 'TOTP not configured' }, 500);
					const totp = new OTPAuth.TOTP({
						algorithm: 'SHA1',
						digits: 6,
						period: 30,
						secret: OTPAuth.Secret.fromBase32(String(user.totp_secret))
					});
					if (totp.validate({ token: totp_code, window: 1 }) === null) {
						return jsonResponse({ error: 'Invalid TOTP code' }, 401);
					}
				}

				// Delete User and Data
				
				// 1. Delete images (Avatar + Post images)
				const posts: any = await env.cforum_db.prepare('SELECT content FROM posts WHERE author_id = ?').bind(user_id).all();
				const deletionPromises: Promise<any>[] = [];
				
				if (user.avatar_url) {
					deletionPromises.push(deleteImage(env as unknown as S3Env, user.avatar_url, user_id));
				}
				
				if (posts.results) {
					for (const post of posts.results) {
						const imageUrls = extractImageUrls(post.content as string);
						imageUrls.forEach(url => deletionPromises.push(deleteImage(env as unknown as S3Env, url, user_id)));
					}
				}
				
				if (deletionPromises.length > 0) {
					 ctx.waitUntil(Promise.all(deletionPromises).catch(err => console.error('Failed to delete user images', err)));
				}

				// 1.5 Detach reply chains that point at comments we are about to delete
				await env.cforum_db.prepare('UPDATE comments SET parent_id = NULL WHERE parent_id IN (SELECT id FROM comments WHERE post_id IN (SELECT id FROM posts WHERE author_id = ?) OR author_id = ?)').bind(user_id, user_id).run();

				// 2. Delete likes/comments ON user's posts (Cascade manually)
				await env.cforum_db.prepare('DELETE FROM likes WHERE post_id IN (SELECT id FROM posts WHERE author_id = ?)').bind(user_id).run();
				await env.cforum_db.prepare('DELETE FROM comments WHERE post_id IN (SELECT id FROM posts WHERE author_id = ?)').bind(user_id).run();

				// 3. Delete user's activity
				await env.cforum_db.prepare('DELETE FROM likes WHERE user_id = ?').bind(user_id).run();
				await env.cforum_db.prepare('DELETE FROM comments WHERE author_id = ?').bind(user_id).run();
				
				// 3.5 Kill login sessions (FK -> users, otherwise the delete below fails)
				await env.cforum_db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user_id).run();

				// 4. Delete posts and user
				await env.cforum_db.prepare('DELETE FROM posts WHERE author_id = ?').bind(user_id).run();
				await env.cforum_db.prepare('DELETE FROM users WHERE id = ?').bind(user_id).run();
				
				await security.logAudit(userPayload.id, 'DELETE_ACCOUNT', 'user', String(user_id), {}, request);

				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/user/totp/setup
		if (url.pathname === '/api/user/totp/setup' && method === 'POST') {
			try {
				const userPayload = await authenticate(request);
				const user_id = userPayload.id; // Force use of authenticated ID
				
				const secret = new OTPAuth.Secret({ size: 20 });
				const secretBase32 = secret.base32;

				await env.cforum_db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 0 WHERE id = ?').bind(secretBase32, user_id).run();

				const user = await env.cforum_db.prepare('SELECT email FROM users WHERE id = ?').bind(user_id).first<DBUserEmail>();
			if (!user) return jsonResponse({ error: 'User not found' }, 404);
				
				await security.logAudit(userPayload.id, 'SETUP_TOTP', 'user', String(user_id), {}, request);

				const totp = new OTPAuth.TOTP({
					issuer: 'CloudflareForum',
					label: user.email,
					algorithm: 'SHA1',
					digits: 6,
					period: 30,
					secret: secret
				});

				return jsonResponse({ 
					secret: secretBase32,
					uri: totp.toString() 
				});
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/user/totp/verify
		if (url.pathname === '/api/user/totp/verify' && method === 'POST') {
			try {
				const userPayload = await authenticate(request);
				const body = await request.json() as any;
				const { token } = body;
				const user_id = userPayload.id; // Force use of authenticated ID

				if (!token) return jsonResponse({ error: 'Missing parameters' }, 400);

				const user = await env.cforum_db.prepare('SELECT totp_secret FROM users WHERE id = ?').bind(user_id).first<DBUserTotp>();
				
				if (!user || !user.totp_secret) return jsonResponse({ error: 'TOTP not setup' }, 400);

				const totp = new OTPAuth.TOTP({
					algorithm: 'SHA1',
					digits: 6,
					period: 30,
					secret: OTPAuth.Secret.fromBase32(user.totp_secret)
				});

				const delta = totp.validate({ token: token, window: 1 });

				if (delta !== null) {
					await env.cforum_db.prepare('UPDATE users SET totp_enabled = 1 WHERE id = ?').bind(user_id).run();
					await security.logAudit(userPayload.id, 'ENABLE_TOTP', 'user', String(user_id), {}, request);
					return jsonResponse({ success: true });
				} else {
					return jsonResponse({ error: 'Invalid code' }, 400);
				}
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/auth/forgot-password
		if (url.pathname === '/api/auth/forgot-password' && method === 'POST') {
			try {
				const body = await request.json() as any;

				// Turnstile Check
				const ip = request.headers.get('CF-Connecting-IP') || '127.0.0.1';
				if (!(await checkTurnstile(body, ip))) {
					return jsonResponse({ error: 'Turnstile verification failed' }, 403);
				}

				const { email } = body;
				if (!email) return jsonResponse({ error: 'Missing email' }, 400);

				const user = await env.cforum_db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
				if (!user) return jsonResponse({ success: true }); // Silent fail

				const token = generateToken();
				const expires = Date.now() + 3600000; // 1 hour

				await env.cforum_db.prepare('UPDATE users SET reset_token = ?, reset_token_expires = ? WHERE id = ?')
					.bind(token, expires, user.id).run();

				const baseUrl = getBaseUrl();
				const resetLink = `${baseUrl}/reset?token=${token}`;
				
				const emailHtml = `
					<h1>密码重置请求</h1>
					<p>请点击下方链接重置您的密码：</p>
					<a href="${resetLink}">重置密码</a>
					<p>如果您未请求此操作，请忽略此邮件。</p>
					<p>此链接将在 1 小时后失效。</p>
				`;

				ctx.waitUntil(sendEmail(email, '密码重置请求', emailHtml, env).catch(console.error));
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /auth/reset-password
		if (url.pathname === '/api/auth/reset-password' && method === 'POST') {
			try {
				const body = await request.json() as any;

				// Turnstile Check
				const ip = request.headers.get('CF-Connecting-IP') || '127.0.0.1';
				if (!(await checkTurnstile(body, ip))) {
					return jsonResponse({ error: 'Turnstile verification failed' }, 403);
				}

				const { token, new_password, totp_code } = body;
				if (!token || !new_password) return jsonResponse({ error: 'Missing parameters' }, 400);

				if (new_password.length < 8 || new_password.length > 16) return jsonResponse({ error: 'Password must be 8-16 characters' }, 400);

				// Verify token
				const user = await env.cforum_db.prepare('SELECT * FROM users WHERE reset_token = ?').bind(token).first<DBUser>();
				if (!user) return jsonResponse({ error: 'Invalid token' }, 400);
				if (!user.reset_token_expires || Date.now() > user.reset_token_expires) return jsonResponse({ error: 'Token expired' }, 400);

				// If user has 2FA, require it
				if (user.totp_enabled) {
					if (!totp_code) return jsonResponse({ error: 'TOTP_REQUIRED' }, 403);
					if (!user.totp_secret) return jsonResponse({ error: 'TOTP not configured' }, 500);
					const totp = new OTPAuth.TOTP({
						algorithm: 'SHA1',
						digits: 6,
						period: 30,
						secret: OTPAuth.Secret.fromBase32(String(user.totp_secret))
					});
					if (totp.validate({ token: totp_code, window: 1 }) === null) {
						return jsonResponse({ error: 'Invalid TOTP code' }, 401);
					}
				}

				const passwordHash = await hashPassword(new_password);
				await env.cforum_db.prepare('UPDATE users SET password = ?, reset_token = NULL, reset_token_expires = NULL WHERE id = ?')
					.bind(passwordHash, user.id).run();

				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/user/change-email
		if (url.pathname === '/api/user/change-email' && method === 'POST') {
			try {
				const userPayload = await authenticate(request);
				const body = await request.json() as any;
				const { new_email, totp_code } = body; 
				
				if (!new_email) return jsonResponse({ error: 'Missing parameters' }, 400);
				
				if (new_email.length > 50) return jsonResponse({ error: 'Email too long (Max 50 chars)' }, 400);
				
				const user_id = userPayload.id;

const user = await env.cforum_db.prepare('SELECT * FROM users WHERE id = ?').bind(user_id).first<DBUser>();
				if (!user) return jsonResponse({ error: 'User not found' }, 404);

				// Verify 2FA if enabled
				if (user.totp_enabled) {
					if (!totp_code) return jsonResponse({ error: 'TOTP_REQUIRED' }, 403);
					if (!user.totp_secret) return jsonResponse({ error: 'TOTP not configured' }, 500);
					const totp = new OTPAuth.TOTP({
						algorithm: 'SHA1',
						digits: 6,
						period: 30,
						secret: OTPAuth.Secret.fromBase32(String(user.totp_secret))
					});
					if (totp.validate({ token: totp_code, window: 1 }) === null) {
						return jsonResponse({ error: 'Invalid TOTP code' }, 401);
					}
				}

				// Check if email already exists
				const exists = await env.cforum_db.prepare('SELECT id FROM users WHERE email = ?').bind(new_email).first();
				if (exists) return jsonResponse({ error: 'Email already in use' }, 400);

				const token = generateToken();
				await env.cforum_db.prepare('UPDATE users SET pending_email = ?, email_change_token = ? WHERE id = ?')
					.bind(new_email, token, user.id).run();
				
				await security.logAudit(userPayload.id, 'CHANGE_EMAIL_INIT', 'user', String(user_id), { new_email }, request);

				const baseUrl = getBaseUrl();
				const verifyLink = `${baseUrl}/api/verify-email-change?token=${token}`;
				const emailHtml = `
					<h1>确认更换邮箱</h1>
					<p>请点击下方链接确认将您的邮箱更换为 ${new_email}：</p>
					<a href="${verifyLink}">确认更换</a>
				`;

				ctx.waitUntil(sendEmail(new_email, '确认更换邮箱', emailHtml, env).catch(console.error));
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// GET /api/verify-email-change
		if (url.pathname === '/api/verify-email-change' && method === 'GET') {
			const token = url.searchParams.get('token');
			if (!token) return new Response('Missing token', { status: 400 });

			try {
const user = await env.cforum_db.prepare('SELECT * FROM users WHERE email_change_token = ?').bind(token).first<DBUser>();
				if (!user) return new Response('Invalid token', { status: 400 });

				await env.cforum_db.prepare('UPDATE users SET email = ?, pending_email = NULL, email_change_token = NULL WHERE id = ?')
					.bind(user.pending_email, user.id).run();

				return Response.redirect(`${getBaseUrl()}/?email_changed=true`, 302);
			} catch (e) {
				return new Response('Failed', { status: 500 });
			}
		}

		// POST /api/admin/users/:id/update (Admin direct update)
		if (url.pathname.match(/^\/api\/admin\/users\/\d+\/update$/) && method === 'POST') {
			const id = url.pathname.split('/')[4];
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const body = await request.json() as any;
				const { password, email, username, avatar_url, role, verified, study_access } = body;

				if (password && (password.length < 8 || password.length > 16)) return jsonResponse({ error: 'Password must be 8-16 characters' }, 400);

				if (password) {
					const hash = await hashPassword(password);
					await env.cforum_db.prepare('UPDATE users SET password = ? WHERE id = ?').bind(hash, id).run();
				}
				if (email) {
					if (email.length > 50) return jsonResponse({ error: 'Email too long (Max 50 chars)' }, 400);
					await env.cforum_db.prepare('UPDATE users SET email = ? WHERE id = ?').bind(email, id).run();
				}
				if (avatar_url !== undefined) {
					// Allow clearing avatar with empty string or null -> Force Regenerate Default
					if (!avatar_url) {
						// Reset to Default
						const identicon = await generateIdenticon(String(id));
						await env.cforum_db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').bind(identicon, id).run();
					} else {
						if (avatar_url.length > 5000) return jsonResponse({ error: 'Avatar URL too long (Max 500 chars)' }, 400);
						if (!/^https?:\/\//i.test(avatar_url) && !avatar_url.startsWith('data:image/svg+xml')) return jsonResponse({ error: 'Invalid Avatar URL' }, 400);
						await env.cforum_db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').bind(avatar_url, id).run();
					}

					// Notify Avatar Change
					const notifyAvatar = await env.cforum_db.prepare("SELECT value FROM settings WHERE key = 'notify_on_avatar_change'").first<DBSetting>();
					if (notifyAvatar && notifyAvatar.value === '1') {
						const user = await env.cforum_db.prepare('SELECT email, username FROM users WHERE id = ?').bind(id).first<{email:string;username:string}>();
						if (user) {
							const emailHtml = `
								<h1>头像已更新</h1>
								<p>您的头像已被管理员更新。</p>
							`;
							ctx.waitUntil(sendEmail(user.email, '您的头像已更新', emailHtml, env).catch(console.error));
						}
					}
				}
				// 更新角色
				if (role) {
    				await env.cforum_db.prepare('UPDATE users SET role = ? WHERE id = ?').bind(role, id).run();
				}
				// 单独开关「学习交流」分区访问权限
				if (study_access !== undefined) {
					await env.cforum_db.prepare('UPDATE users SET study_access = ? WHERE id = ?').bind(study_access ? 1 : 0, id).run();
				}

				// 更新验证状态
				if (verified !== undefined) {
    				await env.cforum_db.prepare('UPDATE users SET verified = ? WHERE id = ?').bind(verified ? 1 : 0, id).run();
				}
				if (username) {
					if (username.length > 20) return jsonResponse({ error: 'Username too long (Max 20 chars)' }, 400);
					if (isVisuallyEmpty(username)) return jsonResponse({ error: 'Username cannot be empty' }, 400);
					if (hasInvisibleCharacters(username)) return jsonResponse({ error: 'Username contains invalid invisible characters' }, 400);
					if (hasControlCharacters(username)) return jsonResponse({ error: 'Username contains invalid control characters' }, 400);
					
					await env.cforum_db.prepare('UPDATE users SET username = ? WHERE id = ?').bind(username, id).run();

					// Notify user about username change
					const notifyUsername = await env.cforum_db.prepare("SELECT value FROM settings WHERE key = 'notify_on_username_change'").first<DBSetting>();
					if (notifyUsername && notifyUsername.value === '1') {
						const user = await env.cforum_db.prepare('SELECT email, username FROM users WHERE id = ?').bind(id).first<{email:string;username:string}>();
						if (user) {
							const emailHtml = `
								<h1>用户名已修改</h1>
								<p>您的用户名已被管理员修改为 <strong>${username}</strong>。</p>
								<p>如有疑问，请联系管理员。</p>
							`;
							ctx.waitUntil(sendEmail(user.email, '您的用户名已修改', emailHtml, env).catch(console.error));
						}
					}
				}
				
				await security.logAudit(userPayload.id, 'ADMIN_UPDATE_USER', 'user', id, { username, email, avatar_url, passwordChanged: !!password, study_access }, request);

				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// GET /api/spaces —— 分区列表（含各分区帖子数）
		if (url.pathname === '/api/spaces' && method === 'GET') {
			try {
				const viewerSpace = await optionalAuthUser(request);
				const canStudySpace = await userCanStudy(viewerSpace);
				const { results } = await env.cforum_db.prepare(
					`SELECT space, COUNT(*) as count FROM posts GROUP BY space`
				).all();
				const counts: any = {};
				for (const r of ((results || []) as any[])) counts[r.space] = Number(r.count || 0);
				return jsonResponse(SPACES.filter((sp) => canStudySpace || sp.key !== 'study').map((sp) => ({ ...sp, count: counts[sp.key] || 0 })));
			} catch (e) {
				return handleError(e);
			}
		}

		// GET /api/categories
		if (url.pathname === '/api/categories' && method === 'GET') {
			try {
				const spaceFilter = (url.searchParams.get('space') || '').trim();
				const wantedSpace = spaceFilter ? normalizeSpace(spaceFilter) : '';
				let canStudyCats = false;
				// 显式请求战争雷霆分区时结果对所有访客一致，无需校验登录态或查询权限
				if (wantedSpace !== 'wt') {
					const viewerCats = await optionalAuthUser(request);
					canStudyCats = await userCanStudy(viewerCats);
				}
				let catSql = 'SELECT * FROM categories';
				const catParams: any[] = [];
				if (wantedSpace) {
					if (wantedSpace === 'study' && !canStudyCats) return zoneDeniedResponse();
					catSql += ' WHERE space = ?'; catParams.push(wantedSpace);
				} else if (!canStudyCats) {
					catSql += " WHERE space = 'wt'";
				}
				catSql += ' ORDER BY created_at ASC';
				const { results } = await env.cforum_db.prepare(catSql).bind(...catParams).all();
				return jsonResponse(results);
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/admin/categories
		if (url.pathname === '/api/admin/categories' && method === 'POST') {
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const body = await request.json() as any;
				const { name, space } = body;
				if (!name) return jsonResponse({ error: 'Missing name' }, 400);
				
				const { success } = await env.cforum_db.prepare('INSERT INTO categories (name, space) VALUES (?, ?)').bind(name, normalizeSpace(space)).run();
				await security.logAudit(userPayload.id, 'CREATE_CATEGORY', 'category', name, {}, request);
				return jsonResponse({ success });
			} catch (e) {
				return handleError(e);
			}
		}

		// PUT /api/admin/categories/:id
		if (url.pathname.match(/^\/api\/admin\/categories\/\d+$/) && method === 'PUT') {
			const id = url.pathname.split('/')[4];
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const body = await request.json() as any;
				const { name, space } = body;
				if (!name) return jsonResponse({ error: 'Missing name' }, 400);
				
				if (space !== undefined && space !== null && String(space).trim() !== '') {
					const sp = normalizeSpace(space);
					await env.cforum_db.prepare('UPDATE categories SET name = ?, updated_at = CURRENT_TIMESTAMP, space = ? WHERE id = ?').bind(name, sp, id).run();
					// 板块换区后，其下帖子一并跟随
					await env.cforum_db.prepare('UPDATE posts SET space = ? WHERE category_id = ?').bind(sp, id).run();
				} else {
					await env.cforum_db.prepare('UPDATE categories SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').bind(name, id).run();
				}
				await security.logAudit(userPayload.id, 'UPDATE_CATEGORY', 'category', id, { name, space }, request);
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// DELETE /api/admin/categories/:id
		if (url.pathname.match(/^\/api\/admin\/categories\/\d+$/) && method === 'DELETE') {
			const id = url.pathname.split('/')[4];
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				// Check if there are posts in this category
				const count = await env.cforum_db.prepare('SELECT COUNT(*) as count FROM posts WHERE category_id = ?').bind(id).first<number>('count');
				if ((count ?? 0) > 0) {
					return jsonResponse({ error: 'Cannot delete category with existing posts' }, 400);
				}
				
				await env.cforum_db.prepare('DELETE FROM categories WHERE id = ?').bind(id).run();
				await security.logAudit(userPayload.id, 'DELETE_CATEGORY', 'category', id, {}, request);
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// --- ADMIN ROUTES ---

		// GET /api/admin/stats
		if (url.pathname === '/api/admin/stats' && method === 'GET') {
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const [userCount, postCount, commentCount] = await Promise.all([
					env.cforum_db.prepare('SELECT COUNT(*) as count FROM users').first<number>('count'),
					env.cforum_db.prepare('SELECT COUNT(*) as count FROM posts').first<number>('count'),
					env.cforum_db.prepare('SELECT COUNT(*) as count FROM comments').first<number>('count')
				]);
				
				return jsonResponse({
					users: userCount,
					posts: postCount,
					comments: commentCount
				});
			} catch (e) {
				return handleError(e);
			}
		}

		// GET /api/admin/users
		if (url.pathname === '/api/admin/users' && method === 'GET') {
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const { results } = await env.cforum_db.prepare('SELECT id, email, username, role, verified, created_at, avatar_url, study_access FROM users ORDER BY created_at DESC').all();
				return jsonResponse(results);
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/admin/users/:id/verify (Manual Verify)
		if (url.pathname.match(/^\/api\/admin\/users\/\d+\/verify$/) && method === 'POST') {
			const id = url.pathname.split('/')[4];
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const { success } = await env.cforum_db.prepare('UPDATE users SET verified = 1, verification_token = NULL WHERE id = ?').bind(id).run();
				await security.logAudit(userPayload.id, 'MANUAL_VERIFY_USER', 'user', id, {}, request);

				// Notification
				const setting = await env.cforum_db.prepare("SELECT value FROM settings WHERE key = 'notify_on_manual_verify'").first<DBSetting>();
				if (setting && setting.value === '1') {
					const user = await env.cforum_db.prepare('SELECT email, username FROM users WHERE id = ?').bind(id).first<{email:string;username:string}>();
					if (!user) throw new Error('User unexpectedly missing');
					const emailHtml = `
						<h1>账户已验证</h1>
						<p>您的账户 (用户名: <strong>${user.username}</strong>) 已通过管理员手动验证。</p>
						<p>您现在可以登录并使用所有功能。</p>
					`;
					ctx.waitUntil(sendEmail(user.email as string, '您的账户已通过验证', emailHtml, env).catch(console.error));
				}

				return jsonResponse({ success });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/admin/users/:id/resend (Resend Verification Email)
		if (url.pathname.match(/^\/api\/admin\/users\/\d+\/resend$/) && method === 'POST') {
			const id = url.pathname.split('/')[4];
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const user = await env.cforum_db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<DBUser>();
				if (!user) return jsonResponse({ error: 'User not found' }, 404);
				if (user.verified) return jsonResponse({ error: 'User already verified' }, 400);

				// Generate new token if needed, or use existing
				let token = user.verification_token;
				if (!token) {
					token = generateToken();
					await env.cforum_db.prepare('UPDATE users SET verification_token = ? WHERE id = ?').bind(token, id).run();
				}

				const baseUrl = getBaseUrl();
				const verifyLink = `${baseUrl}/api/verify?token=${token}`;
				const emailHtml = `
					<h1>欢迎加入论坛，${user.username}！</h1>
					<p>请点击下方链接验证您的邮箱地址：</p>
					<a href="${verifyLink}">验证邮箱</a>
					<p>如果您未请求此操作，请忽略此邮件。</p>
				`;

				ctx.waitUntil(
					sendEmail(user.email, '请验证您的邮箱', emailHtml, env)
						.catch(err => console.error('[Background Email Error]', err))
				);
				
				await security.logAudit(userPayload.id, 'RESEND_VERIFY_EMAIL', 'user', id, {}, request);

				return jsonResponse({ success: true, message: '验证邮件已发送' });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/admin/users/:id/mail (Quick email to a user)
		if (url.pathname.match(/^\/api\/admin\/users\/\d+\/mail$/) && method === 'POST') {
			const id = url.pathname.split('/')[4];
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const body = await request.json() as { subject?: string; content?: string };
				const subject = String(body.subject || '').trim() || '来自 CForum 站长的私信';
				const content = String(body.content || '').trim();
				if (!content) return jsonResponse({ error: '请填写私信内容' }, 400);
				if (content.length > 3000) return jsonResponse({ error: '私信内容最多 3000 字' }, 400);
				if (subject.length > 80) return jsonResponse({ error: '标题最多 80 字' }, 400);

				const user = await env.cforum_db.prepare('SELECT id, email, username FROM users WHERE id = ?').bind(id).first<{ id: number; email: string; username: string }>();
				if (!user) return jsonResponse({ error: 'User not found' }, 404);
				if (!user.email) return jsonResponse({ error: '该用户没有可用的邮箱' }, 400);

				const mailEsc = (v: string) => String(v)
					.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
					.replace(/"/g, '&quot;');
				const paragraphs = mailEsc(content).split('\n')
					.map(line => line.trim() ? `<p>${line}</p>` : '<p style="height:8px"></p>')
					.join('');
				const emailHtml = `
					<h1>${mailEsc(subject)}</h1>
					<p>${mailEsc(user.username)}，你好：</p>
					${paragraphs}
					<p style="color:#888;font-size:12px;margin-top:20px">—— CForum 站长<br>本邮件由管理员在后台手动发送，可直接回复与站长联系：${getBaseUrl()}</p>
				`;

				try {
					await sendEmail(user.email, subject, emailHtml, env);
				} catch (err) {
					console.error('[Admin mail] send failed', err);
					return jsonResponse({ error: '邮件发送失败，请检查邮箱服务配置后重试' }, 502);
				}
				await security.logAudit(userPayload.id, 'ADMIN_SEND_MAIL', 'user', String(id), { subject }, request);

				return jsonResponse({ success: true, to: user.email });
			} catch (e) {
				return handleError(e);
			}
		}

		// DELETE /api/admin/users/:id
		if (url.pathname.startsWith('/api/admin/users/') && method === 'DELETE') {
			const id = url.pathname.split('/').pop();
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				// 0. Delete user avatar and post images
				const user = await env.cforum_db.prepare('SELECT avatar_url FROM users WHERE id = ?').bind(id).first<{avatar_url?: string}>();
				const posts = await env.cforum_db.prepare('SELECT content FROM posts WHERE author_id = ?').bind(id).all();
				
				const deletionPromises: Promise<any>[] = [];
				if (user && user.avatar_url) {
					deletionPromises.push(deleteImage(env as unknown as S3Env, user.avatar_url, id));
				}
				if (posts.results) {
					for (const post of posts.results) {
						const imageUrls = extractImageUrls(post.content as string);
						imageUrls.forEach(url => deletionPromises.push(deleteImage(env as unknown as S3Env, url, id)));
					}
				}
				if (deletionPromises.length > 0) {
					ctx.waitUntil(Promise.all(deletionPromises).catch(err => console.error('Failed to delete user images', err)));
				}

				// 0.5 Detach reply chains that point at comments we are about to delete
				await env.cforum_db.prepare('UPDATE comments SET parent_id = NULL WHERE parent_id IN (SELECT id FROM comments WHERE post_id IN (SELECT id FROM posts WHERE author_id = ?) OR author_id = ?)').bind(id, id).run();

				// 1. Delete likes and comments ON the user's posts (to avoid orphans)
				await env.cforum_db.prepare('DELETE FROM likes WHERE post_id IN (SELECT id FROM posts WHERE author_id = ?)').bind(id).run();
				await env.cforum_db.prepare('DELETE FROM comments WHERE post_id IN (SELECT id FROM posts WHERE author_id = ?)').bind(id).run();

				// 2. Delete the user's own activity (likes and comments they made)
				await env.cforum_db.prepare('DELETE FROM likes WHERE user_id = ?').bind(id).run();
				await env.cforum_db.prepare('DELETE FROM comments WHERE author_id = ?').bind(id).run();

				// 3. Delete the user's posts
				await env.cforum_db.prepare('DELETE FROM posts WHERE author_id = ?').bind(id).run();

				// 3.5 Kill login sessions (FK -> users, otherwise the delete below fails)
				await env.cforum_db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();

				// 4. Finally, delete the user
				const userToDelete = await env.cforum_db.prepare('SELECT email, username FROM users WHERE id = ?').bind(id).first();
				await env.cforum_db.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
				
				await security.logAudit(userPayload.id, 'ADMIN_DELETE_USER', 'user', String(id), {}, request);

				// Notification
				if (userToDelete) {
					const setting = await env.cforum_db.prepare("SELECT value FROM settings WHERE key = 'notify_on_user_delete'").first();
					if (setting && setting.value === '1') {
						const emailHtml = `
							<h1>账户已删除</h1>
							<p>您的账户 (用户名: <strong>${userToDelete.username}</strong>) 已被管理员删除。</p>
							<p>如果您认为这是误操作，请联系管理员。</p>
						`;
						ctx.waitUntil(sendEmail(userToDelete.email as string, '您的账户已被删除', emailHtml, env).catch(console.error));
					}
				}

				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/admin/sync/wtmodtool —— 手动触发一次同步
		if (url.pathname === '/api/admin/sync/wtmodtool' && method === 'POST') {
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);
				const r = await syncWtModTool(env);
				await security.logAudit(userPayload.id, 'SYNC_WTMODTOOL', 'post', String(r && r.postId || ''), { action: r && r.action, version: r && r.version }, request);
				return jsonResponse(r);
			} catch (e) {
				return handleError(e);
			}
		}

		// DELETE /api/admin/posts/:id
		if (url.pathname.startsWith('/api/admin/posts/') && method === 'DELETE') {
			const id = url.pathname.split('/').pop();
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				// Delete images in post
				const post: any = await env.cforum_db.prepare('SELECT content, author_id, is_system FROM posts WHERE id = ?').bind(id).first();
				if (post && Number(post.is_system) === 1) return jsonResponse({ error: '系统同步帖不可删除' }, 400);
				if (post) {
					const imageUrls = extractImageUrls(post.content as string);
					if (imageUrls.length > 0) {
						ctx.waitUntil(Promise.all(imageUrls.map(url => deleteImage(env as unknown as S3Env, url, post.author_id as number))).catch(err => console.error('Failed to delete post images', err)));
					}
				}

				await env.cforum_db.prepare('DELETE FROM likes WHERE post_id = ?').bind(id).run();
				await env.cforum_db.prepare('DELETE FROM comments WHERE post_id = ?').bind(id).run();
				await env.cforum_db.prepare('DELETE FROM posts WHERE id = ?').bind(id).run();
				
				await security.logAudit(userPayload.id, 'ADMIN_DELETE_POST', 'post', String(id), {}, request);
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// DELETE /api/admin/comments/:id
		if (url.pathname.startsWith('/api/admin/comments/') && method === 'DELETE') {
			const id = url.pathname.split('/').pop();
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				// Delete the comment AND its children (orphans prevention)
				await env.cforum_db.prepare('DELETE FROM comments WHERE parent_id = ?').bind(id).run();
				await env.cforum_db.prepare('DELETE FROM comments WHERE id = ?').bind(id).run();
				
				await security.logAudit(userPayload.id, 'ADMIN_DELETE_COMMENT', 'comment', String(id), {}, request);
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/admin/posts/:id/pin
		if (url.pathname.match(/^\/api\/admin\/posts\/\d+\/pin$/) && method === 'POST') {
			const id = url.pathname.split('/')[4];
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const body = await request.json() as any;
				const { pinned } = body;
				await env.cforum_db.prepare('UPDATE posts SET is_pinned = ? WHERE id = ?').bind(pinned ? 1 : 0, id).run();
				
				await security.logAudit(userPayload.id, 'ADMIN_PIN_POST', 'post', id, { pinned }, request);
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/admin/posts/:id/move
		if (url.pathname.match(/^\/api\/admin\/posts\/\d+\/move$/) && method === 'POST') {
			const id = url.pathname.split('/')[4];
			try {
				const userPayload = await authenticate(request);
				if (userPayload.role !== 'admin') return jsonResponse({ error: 'Unauthorized' }, 403);

				const body = await request.json() as any;
				const { category_id } = body;
				
				// Validate category exists if provided
				if (category_id) {
					const category = await env.cforum_db.prepare('SELECT id FROM categories WHERE id = ?').bind(category_id).first();
					if (!category) return jsonResponse({ error: 'Category not found' }, 404);
				}

				await env.cforum_db.prepare(
					'UPDATE posts SET category_id = ?, space = COALESCE((SELECT space FROM categories WHERE id = ?), space) WHERE id = ?'
				).bind(category_id || null, category_id || null, id).run();
				
				await security.logAudit(userPayload.id, 'ADMIN_MOVE_POST', 'post', id, { category_id }, request);
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// --- END ADMIN ROUTES ---

		// TEST: Email Debug
		if (url.pathname === '/api/test-email' && method === 'POST') {
			try {
				// Admin only: this endpoint spends our Resend quota and QQ SMTP reputation.
				const tester = await authenticate(request);
				if (!tester || tester.role !== 'admin') {
					return jsonResponse({ error: 'Unauthorized' }, 403);
				}
				const body = await request.json() as any;
				const { to } = body;
				if (!to) return jsonResponse({ error: '缺少收件人地址' }, 400);

				console.log('[DEBUG] Starting test email to:', to);
				await sendEmail(to, '测试邮件', '<h1>你好</h1><p>这是一封测试邮件。</p>', env);
				console.log('[DEBUG] Test email sent successfully');
				
				return jsonResponse({ success: true, message: '邮件已发送' });
			} catch (e) {
				console.error('[DEBUG] Test email failed:', e);
				return handleError(e);
			}
		}

		// AUTH: Register
		if (url.pathname === '/api/register' && method === 'POST') {
			try {
				const body = await request.json() as any;

				// Turnstile Check
				const ip = request.headers.get('CF-Connecting-IP') || '127.0.0.1';
				if (!(await checkTurnstile(body, ip))) {
					return jsonResponse({ error: 'Turnstile verification failed' }, 403);
				}

				const { email, username, password } = body;
				if (!email || !username || !password) {
					return jsonResponse({ error: 'Missing email, username or password' }, 400);
				}

				if (email.length > 50) return jsonResponse({ error: 'Email too long (Max 50 chars)' }, 400);

				if (username.length > 20) return jsonResponse({ error: 'Username too long (Max 20 chars)' }, 400);
				if (isVisuallyEmpty(username)) return jsonResponse({ error: 'Username cannot be empty' }, 400);
				if (hasInvisibleCharacters(username)) return jsonResponse({ error: 'Username contains invalid invisible characters' }, 400);
				if (hasControlCharacters(username)) return jsonResponse({ error: 'Username contains invalid control characters' }, 400);
				if (hasRestrictedKeywords(username)) return jsonResponse({ error: 'Username contains restricted keywords' }, 400);

				if (password.length < 8 || password.length > 16) return jsonResponse({ error: 'Password must be 8-16 characters' }, 400);

				// Check Uniqueness (Combined Query for Performance)
				const existing = await env.cforum_db.prepare('SELECT email, username FROM users WHERE email = ? OR username = ?').bind(email, username).first();
				if (existing) {
					if (existing.email === email) return jsonResponse({ error: 'Email already exists' }, 409);
					return jsonResponse({ error: 'Username already taken' }, 409);
				}

				const passwordHash = await hashPassword(password);
				const verificationToken = generateToken();

				// Pre-check email deliverability (Send a test email first)
				// Note: We don't insert user yet. If email fails, we abort.
				/*const baseUrl = getBaseUrl();
				const verifyLink = `${baseUrl}/api/verify?token=${verificationToken}`;
				
				const emailHtml = `
					<h1>欢迎加入论坛，${username}！</h1>
					<p>请点击下方链接验证您的邮箱地址：</p>
					<a href="${verifyLink}">验证邮箱</a>
					<p>如果您未请求此操作，请忽略此邮件。</p>
				`;

				try {
					await sendEmail(email, '请验证您的邮箱', emailHtml, env);
				} catch (e) {
					console.error('[Registration Email Error]', e);
					const errorMsg = e instanceof Error ? e.message : '未知错误';
					return jsonResponse({ 
						error: `验证邮件发送失败: ${errorMsg}`,
						details: '请检查邮箱地址或联系管理员检查 SMTP 配置'
					}, 400);
				}*/

				const { success, meta } = await env.cforum_db.prepare(
					'INSERT INTO users (email, username, password, role, verified, verification_token, study_access) VALUES (?, ?, ?, "user",1, NULL, 0)'
				).bind(email, username, passwordHash).run();

				const userId = meta?.last_row_id;
				let avatarUrl: string | null = null;

				if (success) {
					// Generate Default Avatar (Identicon)
					// Use ID if available, otherwise fallback to Username
					if (userId) {
						const identicon = await generateIdenticon(String(userId));
						await env.cforum_db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').bind(identicon, userId).run();
						avatarUrl = identicon;
					} else {
						// Fallback if ID retrieval fails (rare in D1)
						const identicon = await generateIdenticon(username);
						// We don't have ID easily without query, but we can update by username or just skip
						await env.cforum_db.prepare('UPDATE users SET avatar_url = ? WHERE username = ?').bind(identicon, username).run();
						avatarUrl = identicon;
					}
				}

				// 注册成功直接签发会话，前端不必再跑一次登录
				let autoLogin: any = null;
				if (success && userId) {
					try {
						const session = await security.generateToken({
							id: userId,
							role: 'user',
							email
						});
						await env.cforum_db.prepare('INSERT INTO sessions (jti, user_id, expires_at) VALUES (?, ?, ?)')
							.bind(session.jti, userId, session.expiresAt).run();
						await security.logAudit(userId, 'REGISTER', 'user', String(userId), { email }, request);
						autoLogin = {
							token: session.token,
							user: {
								id: userId,
								email,
								username,
								avatar_url: avatarUrl,
								role: 'user',
								study_access: 0,
								totp_enabled: false,
								email_notifications: false
							}
						};
					} catch (e) {
						// 签发失败不影响注册本身，前端会退回手动登录
						console.error('[Register auto-login error]', e);
					}
				}

				return jsonResponse({ success, ...(autoLogin || {}), message: '注册成功，已自动登录。' }, 201);
			} catch (e: any) {
				if (e.message && e.message.includes('UNIQUE constraint failed')) {
					return jsonResponse({ error: 'Email already exists' }, 409);
				}
				return handleError(e);
			}
		}

		// AUTH: Verify Email
		if (url.pathname === '/api/verify' && method === 'GET') {
			const token = url.searchParams.get('token');
			if (!token) {
				return new Response('缺少 token', { status: 400 });
			}

			try {
				const { success } = await env.cforum_db.prepare(
					'UPDATE users SET verified = 1, verification_token = NULL WHERE verification_token = ?'
				).bind(token).run();

				if (success) {
					// Redirect to home page with verified param
					return Response.redirect(`${getBaseUrl()}/?verified=true`, 302);
				} else {
					return new Response('token 无效或已过期', { status: 400 });
				}
			} catch (e) {
				return new Response('验证失败', { status: 500 });
			}
		}

		// GET /api/users — 公开用户列表，仅返回非敏感字段，且要求登录
		// 绝不返回 email：未登录即可枚举全站邮箱属于未授权信息泄露
		if (url.pathname === '/api/users' && method === 'GET') {
			try {
				await authenticate(request);
				const { results } = await env.cforum_db.prepare(
					'SELECT id, username, avatar_url, role, created_at FROM users'
				).all();
				return jsonResponse(results);
			} catch (e) {
				return handleError(e);
			}
		}

		// GET /api/user/likes (Get all post IDs liked by user)
		if (url.pathname === '/api/user/likes' && method === 'GET') {
			try {
				const userPayload = await authenticate(request);
				const { results } = await env.cforum_db.prepare('SELECT post_id FROM likes WHERE user_id = ?').bind(userPayload.id).all();
				return jsonResponse(results.map((r: any) => r.post_id));
			} catch (e) {
				return handleError(e);
			}
		}

		// GET /posts
		if (url.pathname === '/api/posts' && method === 'GET') {
			try {
				const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '20') || 20));
				const offset = parseInt(url.searchParams.get('offset') || '0') || 0;
				const categoryId = url.searchParams.get('category_id');
				const spaceParam = (url.searchParams.get('space') || '').trim();
				const viewerZone = await optionalAuthUser(request);
				// 列表只看战争雷霆分区且未指定板块时无需查 study_access，减少一次 D1 往返
				const needsStudyCheck = !(spaceParam === 'wt' && (!categoryId || categoryId === 'uncategorized'));
				let canStudyZone = false;
				if (needsStudyCheck) canStudyZone = await userCanStudy(viewerZone);
				let effectiveSpace = (spaceParam && SPACE_KEYS.indexOf(spaceParam) !== -1) ? spaceParam : '';
				if (spaceParam === 'wt') {
					effectiveSpace = 'wt';
				} else if (!canStudyZone) {
					if (effectiveSpace === 'study') return zoneDeniedResponse();
					effectiveSpace = 'wt';
				}
				if (categoryId && categoryId !== 'uncategorized' && !canStudyZone) {
					const __cat: any = await env.cforum_db.prepare('SELECT space FROM categories WHERE id = ?').bind(categoryId).first();
					if (__cat && normalizeSpace(__cat.space) === 'study') return zoneDeniedResponse();
				}
				const q = (url.searchParams.get('q') || url.searchParams.get('query') || '').trim();
				const sortByRaw = (url.searchParams.get('sort_by') || 'time').trim().toLowerCase();
				const sortDirRaw = (url.searchParams.get('sort_dir') || 'desc').trim().toLowerCase();
				const sortDir = sortDirRaw === 'asc' ? 'ASC' : 'DESC';
				
				let query = `SELECT 
                        posts.*, 
                        users.username as author_name, 
                        users.avatar_url as author_avatar,
                        users.role as author_role,
                        categories.name as category_name,
                        (SELECT COUNT(*) FROM likes WHERE likes.post_id = posts.id) as like_count,
                        (SELECT COUNT(*) FROM comments WHERE comments.post_id = posts.id) as comment_count
                     FROM posts 
                     JOIN users ON posts.author_id = users.id 
                     LEFT JOIN categories ON posts.category_id = categories.id`;
                
                let countQuery = `SELECT COUNT(*) as total FROM posts`;

                const params: any[] = [];
                const countParams: any[] = [];
				const conditions: string[] = [];

                if (categoryId) {
                    if (categoryId === 'uncategorized') {
						conditions.push(`posts.category_id IS NULL`);
                    } else {
						conditions.push(`posts.category_id = ?`);
                        params.push(categoryId);
                        countParams.push(categoryId);
                    }
                }

				if (effectiveSpace) {
					conditions.push(`posts.space = ?`);
					params.push(effectiveSpace);
					countParams.push(effectiveSpace);
				}

				if (q) {
					conditions.push(`(posts.title LIKE ? OR posts.content LIKE ?)`);
					const like = `%${q}%`;
					params.push(like, like);
					countParams.push(like, like);
				}

				if (conditions.length) {
					query += ` WHERE ${conditions.join(' AND ')}`;
					countQuery += ` WHERE ${conditions.join(' AND ')}`;
				}

				const sortExpr =
					sortByRaw === 'likes'
						? `like_count ${sortDir}`
						: sortByRaw === 'comments'
							? `comment_count ${sortDir}`
							: sortByRaw === 'views'
								? `posts.view_count ${sortDir}`
								: `posts.created_at ${sortDir}`;

                query += ` ORDER BY is_pinned DESC, ${sortExpr}, posts.created_at DESC LIMIT ? OFFSET ?`;
                params.push(limit, offset);
				
				const [postsResult, countResult] = await Promise.all([
                    env.cforum_db.prepare(query).bind(...params).all(),
                    env.cforum_db.prepare(countQuery).bind(...countParams).first()
                ]);

				const viewerOk = !!viewerZone;
				const rowsL = (postsResult.results || []) as any[];
				const outPosts = viewerOk ? rowsL : rowsL.map((p: any) => ({
					...p,
					content: String(p.content || '').slice(0, 140),
					locked: true
				}));
				return jsonResponse({
					posts: outPosts,
					total: countResult ? countResult.total : 0
				});
			} catch (e) {
				return handleError(e);
			}
		}

		// GET /api/posts/:id
		if (url.pathname.match(/^\/api\/posts\/\d+$/) && method === 'GET') {
			const postId = url.pathname.split('/')[3];
			try {
				const viewer: any = await authenticate(request); // 帖子详情需登录后查看
				const post = await env.cforum_db.prepare(
					`SELECT 
                        posts.*, 
                        users.username as author_name, 
                        users.avatar_url as author_avatar,
                        users.role as author_role,
                        categories.name as category_name,
                        (SELECT COUNT(*) FROM likes WHERE likes.post_id = posts.id) as like_count,
                        (SELECT COUNT(*) FROM comments WHERE comments.post_id = posts.id) as comment_count
                     FROM posts 
                     JOIN users ON posts.author_id = users.id 
                     LEFT JOIN categories ON posts.category_id = categories.id
                     WHERE posts.id = ?`
				).bind(postId).first();
				
				if (!post) return jsonResponse({ error: 'Post not found' }, 404);
				if ((post as any).space === 'study' && !(await userCanStudy(viewer))) return zoneDeniedResponse();

				try {
					await env.cforum_db.prepare('UPDATE posts SET view_count = COALESCE(view_count, 0) + 1 WHERE id = ?').bind(postId).run();
					(post as any).view_count = Number((post as any).view_count || 0) + 1;
				} catch {}
				
				// Check like status for the logged-in viewer (fallback to user_id query)
				const userId = (viewer && viewer.id) || url.searchParams.get('user_id');
				if (userId) {
					const like = await env.cforum_db.prepare('SELECT id FROM likes WHERE post_id = ? AND user_id = ?').bind(postId, userId).first();
					(post as any).liked = !!like;
				} else {
					(post as any).liked = false;
				}

				return jsonResponse(post);
			} catch (e) {
				return handleError(e);
			}
		}

		// PUT /api/posts/:id
		if (url.pathname.match(/^\/api\/posts\/\d+$/) && method === 'PUT') {
			const postId = url.pathname.split('/')[3];
			try {
				const userPayload = await authenticate(request);
				const body = await request.json() as any;
				const { title, content, category_id } = body; // user_id not needed from body

				if (!title || !content) {
					return jsonResponse({ error: 'Missing parameters' }, 400);
				}

				if (isVisuallyEmpty(title) || isVisuallyEmpty(content)) return jsonResponse({ error: 'Title or content cannot be empty' }, 400);

				if (hasInvisibleCharacters(title) || hasInvisibleCharacters(content)) return jsonResponse({ error: 'Title or content contains invalid invisible characters' }, 400);

				// Check ownership or admin
				const post: any = await env.cforum_db.prepare('SELECT author_id, content, space FROM posts WHERE id = ?').bind(postId).first();
				if (!post) return jsonResponse({ error: 'Post not found' }, 404);

				// Use userPayload for RBAC
				if (post.author_id !== userPayload.id && userPayload.role !== 'admin') {
					return jsonResponse({ error: 'Unauthorized' }, 403);
				}
				if (post.space === 'study' && !(await userCanStudy(userPayload))) {
					return zoneDeniedResponse();
				}

				// Validate Lengths
				if (title.length > 30) return jsonResponse({ error: 'Title too long (Max 30 chars)' }, 400);
				if (content.length > 3000) return jsonResponse({ error: 'Content too long (Max 3000 chars)' }, 400);
				if (hasControlCharacters(title) || hasControlCharacters(content)) return jsonResponse({ error: 'Title or content contains invalid control characters' }, 400);

				// Validate Category
				if (category_id) {
					const category: any = await env.cforum_db.prepare('SELECT id, space FROM categories WHERE id = ?').bind(category_id).first();
					if (!category) return jsonResponse({ error: 'Category not found' }, 400);
					if (normalizeSpace(category.space) === 'study' && !(await userCanStudy(userPayload))) {
						return zoneDeniedResponse();
					}
				}

				// Reclaim attachment objects the author dropped while editing.
				const prevUrls = extractImageUrls(String((post as any).content || ''));
				const nextUrls = new Set(extractImageUrls(content));
				const removedUrls = prevUrls.filter(u => !nextUrls.has(u));
				if (removedUrls.length > 0) {
					ctx.waitUntil(
						Promise.all(removedUrls.map(u => deleteImage(env as unknown as S3Env, u, (post as any).author_id)))
							.catch(err => console.error('Failed to delete removed attachments', err))
					);
				}

				await env.cforum_db.prepare(
					'UPDATE posts SET title = ?, content = ?, category_id = ?, space = COALESCE((SELECT space FROM categories WHERE id = ?), space) WHERE id = ?'
				).bind(title.trim(), content.trim(), category_id || null, category_id || null, postId).run();
				
				await security.logAudit(userPayload.id, 'UPDATE_POST', 'post', postId, { title_length: title.length }, request);

				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// DELETE /api/posts/:id (User delete own post)
		if (url.pathname.match(/^\/api\/posts\/\d+$/) && method === 'DELETE') {
			const id = url.pathname.split('/')[3];
			try {
				const userPayload = await authenticate(request);
				
				// Check ownership
				const post: any = await env.cforum_db.prepare('SELECT author_id, content, is_system FROM posts WHERE id = ?').bind(id).first();
				if (!post) return jsonResponse({ error: 'Post not found' }, 404);
				if (Number(post.is_system) === 1) return jsonResponse({ error: '系统同步帖不可删除' }, 400);
				
				if (post.author_id !== userPayload.id) {
					return jsonResponse({ error: 'Unauthorized' }, 403);
				}

				// Delete images in post
				const imageUrls = extractImageUrls(post.content as string);
				if (imageUrls.length > 0) {
					ctx.waitUntil(Promise.all(imageUrls.map(url => deleteImage(env as unknown as S3Env, url, userPayload.id))).catch(err => console.error('Failed to delete post images', err)));
				}

				await env.cforum_db.prepare('DELETE FROM likes WHERE post_id = ?').bind(id).run();
				await env.cforum_db.prepare('DELETE FROM comments WHERE post_id = ?').bind(id).run();
				await env.cforum_db.prepare('DELETE FROM posts WHERE id = ?').bind(id).run();
				
				await security.logAudit(userPayload.id, 'DELETE_POST', 'post', id, {}, request);
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// GET /api/posts/:id/comments
		if (url.pathname.match(/^\/api\/posts\/\d+\/comments$/) && method === 'POST') {
			const postId = url.pathname.split('/')[3];
			try {
				const userPayload = await authenticate(request);
				const body = await request.json() as any;
				const { content, parent_id } = body;

				// 1. 验证内容
				if (!content || isVisuallyEmpty(content)) {
					return jsonResponse({ error: '评论内容不能为空' }, 400);
				}
				if (content.length > 1000) {
					return jsonResponse({ error: '评论内容过长' }, 400);
				}

				// 2. 验证帖子是否存在
				const post: any = await env.cforum_db.prepare('SELECT id, space FROM posts WHERE id = ?').bind(postId).first();
				if (!post) return jsonResponse({ error: '帖子不存在' }, 404);
				if (post.space === 'study' && !(await userCanStudy(userPayload))) return zoneDeniedResponse();

				// 3. 插入数据库
				const { success } = await env.cforum_db.prepare(
					'INSERT INTO comments (post_id, author_id, content, parent_id) VALUES (?, ?, ?, ?)'
				).bind(postId, userPayload.id, content.trim(), parent_id || null).run();

				await security.logAudit(userPayload.id, 'CREATE_COMMENT', 'comment', 'new', { post_id: postId }, request);

				return jsonResponse({ success: true }, 201);
			} catch (e) {
				return handleError(e);
			}
		}
		if (url.pathname.match(/^\/api\/posts\/\d+\/comments$/) && method === 'GET') {
			const postId = url.pathname.split('/')[3];
			try {
				const viewerCm = await authenticate(request); // 评论需登录后查看
				const postRowCm: any = await env.cforum_db.prepare('SELECT space FROM posts WHERE id = ?').bind(postId).first();
				if (!postRowCm) return jsonResponse({ error: '帖子不存在' }, 404);
				if (postRowCm.space === 'study' && !(await userCanStudy(viewerCm))) return zoneDeniedResponse();
				const { results } = await env.cforum_db.prepare(
					`SELECT comments.*, users.username, users.avatar_url, users.role 
                     FROM comments 
                     JOIN users ON comments.author_id = users.id 
                     WHERE post_id = ? 
                     ORDER BY created_at ASC`
				).bind(postId).all();
				return jsonResponse(results);
			} catch (e) {
				return handleError(e);
			}
		}

		// DELETE /api/comments/:id
		if (url.pathname.match(/^\/api\/comments\/\d+$/) && method === 'DELETE') {
			const id = url.pathname.split('/').pop();
			try {
				const userPayload = await authenticate(request);
				
				// Fetch comment to check ownership
				const comment = await env.cforum_db.prepare('SELECT author_id FROM comments WHERE id = ?').bind(id).first();
				
				if (!comment) return jsonResponse({ error: 'Comment not found' }, 404);

				// Allow deletion if user is author OR admin
				if (comment.author_id !== userPayload.id && userPayload.role !== 'admin') {
					return jsonResponse({ error: 'Unauthorized' }, 403);
				}

				// Delete the comment AND its children (orphans prevention)
				await env.cforum_db.prepare('DELETE FROM comments WHERE parent_id = ?').bind(id).run();
				await env.cforum_db.prepare('DELETE FROM comments WHERE id = ?').bind(id).run();
				
				await security.logAudit(userPayload.id, 'DELETE_COMMENT', 'comment', String(id), {}, request);
				return jsonResponse({ success: true });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /api/posts/:id/like
		if (url.pathname.match(/^\/api\/posts\/\d+\/like$/) && method === 'POST') {
			const postId = url.pathname.split('/')[3];
			try {
				const userPayload = await authenticate(request);
				const userId = userPayload.id;
				const postLikeRow: any = await env.cforum_db.prepare('SELECT space FROM posts WHERE id = ?').bind(postId).first();
				if (!postLikeRow) return jsonResponse({ error: 'Post not found' }, 404);
				if (postLikeRow.space === 'study' && !(await userCanStudy(userPayload))) return zoneDeniedResponse();

				// Toggle like
				const existing = await env.cforum_db.prepare(
					'SELECT id FROM likes WHERE post_id = ? AND user_id = ?'
				).bind(postId, userId).first();

				if (existing) {
					await env.cforum_db.prepare('DELETE FROM likes WHERE id = ?').bind(existing.id).run();
					return jsonResponse({ liked: false });
				} else {
					await env.cforum_db.prepare('INSERT INTO likes (post_id, user_id) VALUES (?, ?)').bind(postId, userId).run();
					return jsonResponse({ liked: true });
				}
			} catch (e) {
				return handleError(e);
			}
		}
		
		// GET /api/posts/:id/like-status
		if (url.pathname.match(/^\/api\/posts\/\d+\/like-status$/) && method === 'GET') {
			const postId = url.pathname.split('/')[3];
			
			try {
				const userPayload = await authenticate(request);
				const postLikeRowS: any = await env.cforum_db.prepare('SELECT space FROM posts WHERE id = ?').bind(postId).first();
				if (!postLikeRowS) return jsonResponse({ error: 'Post not found' }, 404);
				if (postLikeRowS.space === 'study' && !(await userCanStudy(userPayload))) return zoneDeniedResponse();
				const existing = await env.cforum_db.prepare(
					'SELECT id FROM likes WHERE post_id = ? AND user_id = ?'
				).bind(postId, userPayload.id).first();
				return jsonResponse({ liked: !!existing });
			} catch (e) {
				return handleError(e);
			}
		}

		// POST /posts (Protected - in real app check token)
		if (url.pathname === '/api/posts' && method === 'POST') {
			try {
				const userPayload = await authenticate(request);
				const body = await request.json() as any;

				// 发帖不再要求人机验证（仅注册/登录/找回密码保留）

				const { title, content: rawContent, category_id, space: rawSpace } = body;
				const canStudyPost = await userCanStudy(userPayload);
				let space = rawSpace ? normalizeSpace(rawSpace) : (canStudyPost ? 'study' : 'wt');
				let content = rawContent;
				
				if (!title || !content) {
					return jsonResponse({ error: 'Missing title or content' }, 400);
				}
				
				// --- Input Sanitization & Validation (Sync with Frontend) ---
				if (isVisuallyEmpty(title) || isVisuallyEmpty(content)) return jsonResponse({ error: 'Title or content cannot be empty' }, 400);
				
				if (hasInvisibleCharacters(title) || hasInvisibleCharacters(content)) return jsonResponse({ error: 'Title or content contains invalid invisible characters' }, 400);

				// Validate Lengths
				if (title.length > 30) return jsonResponse({ error: 'Title too long (Max 30 chars)' }, 400);
				if (content.length > 3000) return jsonResponse({ error: 'Content too long (Max 3000 chars)' }, 400);

				if (hasControlCharacters(title) || hasControlCharacters(content)) return jsonResponse({ error: 'Title or content contains invalid control characters' }, 400);

				// HTML Escape Content (Backend Enforcement)
				content = content
					.replace(/&/g, '&amp;')
					.replace(/</g, '&lt;')
					.replace(/>/g, '&gt;')
					.replace(/"/g, '&quot;')
					.replace(/'/g, '&#039;');
				
				// Escape Title as well just in case
				const safeTitle = title
					.replace(/&/g, '&amp;')
					.replace(/</g, '&lt;')
					.replace(/>/g, '&gt;')
					.replace(/"/g, '&quot;')
					.replace(/'/g, '&#039;');

				// Validate Category（板块决定分区，避免串区）
				if (category_id) {
					const category: any = await env.cforum_db.prepare('SELECT id, space FROM categories WHERE id = ?').bind(category_id).first();
					if (!category) return jsonResponse({ error: 'Category not found' }, 400);
					if (category.space) space = normalizeSpace(category.space);
				}
				if (!canStudyPost && space === 'study') return zoneDeniedResponse();

				const { success } = await env.cforum_db.prepare(
					'INSERT INTO posts (author_id, title, content, category_id, space) VALUES (?, ?, ?, ?, ?)'
				).bind(userPayload.id, safeTitle.trim(), content.trim(), category_id || null, space).run();
				
				await security.logAudit(userPayload.id, 'CREATE_POST', 'post', 'new', { title_length: safeTitle.length }, request);

				return jsonResponse({ success }, 201);
			} catch (e) {
				return handleError(e);
			}
		}

		if ((method === 'GET' || method === 'HEAD') && !url.pathname.startsWith('/api')) {
			const pathname = url.pathname;
			const postMatch = pathname.match(/^\/posts\/(\d+)$/);
			if (postMatch) {
				const redirectUrl = new URL(request.url);
				redirectUrl.pathname = '/post';
				redirectUrl.search = `?id=${postMatch[1]}`;
				return Response.redirect(redirectUrl.toString(), 302);
			}
			const postAltMatch = pathname.match(/^\/post\/(\d+)$/);
			if (postAltMatch) {
				const redirectUrl = new URL(request.url);
				redirectUrl.pathname = '/post';
				redirectUrl.search = `?id=${postAltMatch[1]}`;
				return Response.redirect(redirectUrl.toString(), 302);
			}
			// 根路径按设备直接分发到桌面/移动页面，避免先下载整页 index.html 再跳转
			if (pathname === '/' && (env as any).ASSETS?.fetch) {
				const ua = request.headers.get('user-agent') || '';
				const mobileUa = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|Windows Phone/i.test(ua);
				const forceMobile = /[?&]mobile=1(?:&|$)/.test(url.search);
				const pageUrl = new URL(request.url);
				pageUrl.pathname = (mobileUa || forceMobile) ? '/m' : '/web';
				const pageRes = await (env as any).ASSETS.fetch(new Request(pageUrl, request));
				if (pageRes.status !== 404) return pageRes;
			}
			// /board/3 → /board?id=3（板块详情，独立页面）
			const boardMatch = pathname.match(/^\/board\/([^/]+)$/);
			if (boardMatch) {
				const redirectUrl = new URL(request.url);
				redirectUrl.pathname = '/board';
				redirectUrl.search = `?id=${encodeURIComponent(boardMatch[1])}`;
				return Response.redirect(redirectUrl.toString(), 302);
			}

			if (!(env as any).ASSETS?.fetch) return new Response('Not Found', { status: 404 });

			// 新版界面：浏览类页面统一交给 /m.html（前端 hash 路由处理）
			// 登录、注册、找回、设置、管理后台仍使用原页面（表单密集，保留原有逻辑）
			if (
				pathname === '/' || pathname === '/m' ||
				pathname === '/post' || pathname === '/board' ||
				pathname === '/boards' || pathname === '/messages'
			) {
				const mUrl = new URL(request.url);
				mUrl.pathname = '/m.html';
				const mRes = await (env as any).ASSETS.fetch(new Request(mUrl, request));
				if (mRes.status !== 404) return mRes;
			}

			const mapped =
				pathname === '/login' ? '/login.html' :
				pathname === '/register' ? '/register.html' :
				pathname === '/forgot' ? '/forgot.html' :
				pathname === '/reset' ? '/reset.html' :
				pathname === '/settings' ? '/settings.html' :
				pathname === '/admin' ? '/admin.html' :
				pathname === '/post' ? '/post.html' :
				pathname === '/boards' ? '/boards.html' :
				pathname === '/board' ? '/board.html' :
				pathname === '/messages' ? '/messages.html' :
				pathname;

			const assetUrl = new URL(request.url);
			assetUrl.pathname = mapped;
			const assetRes = await (env as any).ASSETS.fetch(new Request(assetUrl, request));
			if (assetRes.status !== 404) return assetRes;
			if (mapped !== pathname) {
				const directRes = await (env as any).ASSETS.fetch(request);
				if (directRes.status !== 404) return directRes;
			}
			return new Response('Not Found', { status: 404 });
		}

		return new Response('Not Found', { status: 404 });
	},

	async scheduled(_event: any, env: any, ctx: any) {
		ctx.waitUntil(syncWtModTool(env).catch((e: any) => console.error('WTModTool sync failed', e)));
	}
};
