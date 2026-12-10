import * as React from 'react';
import {
	ArrowLeft,
	ChevronLeft,
	ChevronRight,
	Folder,
	Heart,
	MessageSquare,
	Pin,
	Plus,
	Search,
	X
} from 'lucide-react';

import { PageShell } from '@/components/page-shell';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatDate, type Category, type Post } from '@/lib/api';

const PAGE_SIZE = 10;
const UNCATEGORIZED = 'uncategorized';

const SORTS: { value: string; label: string }[] = [
	{ value: 'time', label: '最新发布' },
	{ value: 'likes', label: '最多点赞' },
	{ value: 'comments', label: '最多回复' },
	{ value: 'views', label: '最多浏览' }
];

const TONES = [
	'from-indigo-500 to-violet-600',
	'from-sky-500 to-blue-600',
	'from-emerald-500 to-teal-600',
	'from-amber-500 to-orange-600',
	'from-rose-500 to-pink-600',
	'from-fuchsia-500 to-purple-600'
];

function toneOf(id: string) {
	if (id === UNCATEGORIZED) return 'from-slate-500 to-slate-700';
	const n = Number(id);
	return TONES[(Number.isFinite(n) ? n : id.length) % TONES.length];
}

function parseQuery() {
	const params = new URLSearchParams(window.location.search);
	let id = (params.get('id') || params.get('category_id') || '').trim();
	if (!id) {
		const m = window.location.pathname.match(/^\/board\/([^/]+)\/?$/);
		if (m) id = decodeURIComponent(m[1]);
	}
	return {
		id,
		q: (params.get('q') || '').trim(),
		sort: params.get('sort') || 'time',
		page: Math.max(1, Number(params.get('page')) || 1)
	};
}

function syncQuery(next: { id: string; q: string; sort: string; page: number }) {
	const params = new URLSearchParams();
	params.set('id', next.id);
	if (next.q) params.set('q', next.q);
	if (next.sort !== 'time') params.set('sort', next.sort);
	if (next.page > 1) params.set('page', String(next.page));
	window.history.replaceState(null, '', `/board?${params.toString()}`);
}

function stripMarkdown(text: string, limit = 120) {
	if (!text) return '';
	let s = text
		.replace(/```[\s\S]*?```/g, ' ')
		.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
		.replace(/<[^>]+>/g, ' ')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/\$\$[\s\S]*?\$\$/g, ' ')
		.replace(/^#{1,6}\s+/gm, '')
		.replace(/[*_~`>|]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (s.length > limit) s = `${s.slice(0, limit)}…`;
	return s;
}

function timeAgo(input?: string | null) {
	if (!input) return '';
	const date = new Date(input.endsWith('Z') ? input : `${input}Z`);
	const diff = (Date.now() - date.getTime()) / 1000;
	if (!Number.isFinite(diff) || diff < 0) return formatDate(input);
	if (diff < 60) return '刚刚';
	if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
	if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
	if (diff < 86400 * 7) return `${Math.floor(diff / 86400)} 天前`;
	return formatDate(input);
}

export function BoardPage() {
	const initial = React.useRef(parseQuery()).current;
	const boardId = initial.id;

	const [name, setName] = React.useState(boardId === UNCATEGORIZED ? '未分类' : '');
	const [q, setQ] = React.useState(initial.q);
	const [qInput, setQInput] = React.useState(initial.q);
	const [sort, setSort] = React.useState(initial.sort);
	const [page, setPage] = React.useState(initial.page);

	const [posts, setPosts] = React.useState<Post[]>([]);
	const [total, setTotal] = React.useState(0);
	const [loading, setLoading] = React.useState(true);
	const [error, setError] = React.useState('');
	const [notFound, setNotFound] = React.useState(!boardId);

	/* 取板块名；拿不到就说明这个 id 不存在 */
	React.useEffect(() => {
		if (!boardId || boardId === UNCATEGORIZED) return;
		let alive = true;
		(async () => {
			try {
				const res = await fetch('/api/categories');
				if (!res.ok) return;
				const list = (await res.json()) as Category[];
				if (!alive) return;
				const hit = list.find((c) => String(c.id) === boardId);
				if (hit) {
					setName(hit.name);
				} else {
					setNotFound(true);
				}
			} catch {
				/* 名字拿不到不影响列表，标题先用默认值 */
			}
		})();
		return () => {
			alive = false;
		};
	}, [boardId]);

	/* 帖子列表 */
	React.useEffect(() => {
		if (!boardId || notFound) {
			setLoading(false);
			return;
		}
		let alive = true;
		setLoading(true);
		setError('');

		const params = new URLSearchParams({
			limit: String(PAGE_SIZE),
			offset: String((page - 1) * PAGE_SIZE),
			category_id: boardId,
			sort_by: sort,
			sort_dir: 'desc'
		});
		if (q) params.set('q', q);

		(async () => {
			try {
				const res = await fetch(`/api/posts?${params.toString()}`);
				if (!res.ok) throw new Error(`加载失败 (${res.status})`);
				const data: any = await res.json();
				if (!alive) return;
				setPosts(Array.isArray(data) ? data : data?.posts || []);
				setTotal(Array.isArray(data) ? data.length : Number(data?.total || 0));
			} catch (e: any) {
				if (alive) setError(String(e?.message || e));
			} finally {
				if (alive) setLoading(false);
			}
		})();

		return () => {
			alive = false;
		};
	}, [boardId, q, sort, page, notFound]);

	/* 浏览器标题跟着板块走 */
	React.useEffect(() => {
		document.title = `${name || '版块'} - CForum`;
	}, [name]);

	/* 地址栏跟着筛选状态走，方便复制分享 */
	React.useEffect(() => {
		if (!boardId) return;
		syncQuery({ id: boardId, q, sort, page });
	}, [boardId, q, sort, page]);

	const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

	function submitSearch(e: React.FormEvent) {
		e.preventDefault();
		setQ(qInput.trim());
		setPage(1);
	}

	function goPage(next: number) {
		const target = Math.min(Math.max(1, next), totalPages);
		if (target === page) return;
		setPage(target);
		window.scrollTo({ top: 0, behavior: 'smooth' });
	}

	const composeHref = `/?category_id=${encodeURIComponent(boardId)}`;

	return (
		<PageShell>
			<nav className="mb-3 flex items-center gap-2 text-[12.5px] text-muted-foreground">
				<a href="/boards" className="transition hover:text-foreground">
					版块
				</a>
				<span className="opacity-50">/</span>
				<span className="truncate text-foreground">{name || '加载中…'}</span>
			</nav>

			{notFound ? (
				<div className="rounded-2xl border border-dashed px-6 py-16 text-center">
					<p className="text-[14px] font-medium">这个版块不存在</p>
					<p className="mt-1.5 text-[13px] text-muted-foreground">可能已经被删除，或者链接里的编号不对。</p>
					<Button asChild size="sm" variant="outline" className="mt-4 h-9 gap-1.5 rounded-lg">
						<a href="/boards">
							<ArrowLeft className="h-4 w-4" />
							回到版块列表
						</a>
					</Button>
				</div>
			) : (
				<>
					<div className="mb-5 flex flex-wrap items-end justify-between gap-3">
						<div className="min-w-0">
							<h1 className="flex items-center gap-2.5 text-xl font-bold tracking-tight sm:text-2xl">
								<span
									className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-gradient-to-br ${toneOf(boardId)} text-white shadow-sm`}
								>
									<Folder className="h-4 w-4" />
								</span>
								<span className="truncate">{name || '版块'}</span>
							</h1>
							<p className="mt-1.5 text-[13px] text-muted-foreground">
								{loading ? '正在加载…' : `${total} 篇主题${q ? ` · 搜索「${q}」` : ''}`}
							</p>
						</div>
						<div className="flex items-center gap-2">
							<Button asChild size="sm" className="h-9 gap-1.5 rounded-lg">
								<a href={composeHref}>
									<Plus className="h-4 w-4" />
									发新帖
								</a>
							</Button>
							<Button asChild variant="outline" size="sm" className="h-9 gap-1.5 rounded-lg">
								<a href="/boards">
									<ArrowLeft className="h-4 w-4" />
									全部版块
								</a>
							</Button>
						</div>
					</div>

					<div className="mb-4 flex flex-wrap items-center gap-2">
						<form onSubmit={submitSearch} className="relative min-w-0 flex-1 sm:max-w-xs">
							<Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
							<Input
								value={qInput}
								onChange={(e) => setQInput(e.target.value)}
								placeholder="在这个版块里搜索"
								className="h-9 rounded-lg pl-9 pr-8 text-[13px]"
								maxLength={60}
							/>
							{qInput ? (
								<button
									type="button"
									onClick={() => {
										setQInput('');
										setQ('');
										setPage(1);
									}}
									className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground transition hover:text-foreground"
									aria-label="清空搜索"
								>
									<X className="h-3.5 w-3.5" />
								</button>
							) : null}
						</form>

						<select
							value={sort}
							onChange={(e) => {
								setSort(e.target.value);
								setPage(1);
							}}
							className="h-9 rounded-lg border bg-background px-3 text-[13px] text-foreground"
							aria-label="排序方式"
						>
							{SORTS.map((s) => (
								<option key={s.value} value={s.value}>
									{s.label}
								</option>
							))}
						</select>
					</div>

					{error ? (
						<div className="rounded-xl border border-rose-500/30 bg-rose-500/5 px-4 py-3 text-[13px] text-rose-500">
							{error}
						</div>
					) : loading ? (
						<div className="space-y-2.5">
							{[0, 1, 2, 3, 4].map((i) => (
								<div key={i} className="h-[104px] animate-pulse rounded-2xl border bg-card" />
							))}
						</div>
					) : posts.length === 0 ? (
						<div className="rounded-2xl border border-dashed px-6 py-16 text-center">
							<p className="text-[14px] font-medium">{q ? '没搜到相关主题' : '这个版块还没有主题'}</p>
							<p className="mt-1.5 text-[13px] text-muted-foreground">
								{q ? '换个关键词试试，或者清空搜索看全部。' : '来发第一帖吧。'}
							</p>
							{!q ? (
								<Button asChild size="sm" className="mt-4 h-9 gap-1.5 rounded-lg">
									<a href={composeHref}>
										<Plus className="h-4 w-4" />
										发新帖
									</a>
								</Button>
							) : null}
						</div>
					) : (
						<div className="space-y-2.5">
							{posts.map((p) => {
								const excerpt = stripMarkdown(p.content || '');
								return (
									<article
										key={p.id}
										className={`group relative overflow-hidden rounded-2xl border bg-card transition duration-200 hover:-translate-y-px hover:border-indigo-500/25 hover:shadow-lg ${
											p.is_pinned ? 'border-amber-500/30' : ''
										}`}
									>
										<span
											className={`pointer-events-none absolute bottom-4 left-0 top-4 w-[3px] rounded-r bg-gradient-to-b transition-opacity ${
												p.is_pinned
													? 'from-amber-500 to-orange-500 opacity-100'
													: 'from-indigo-500 to-violet-500 opacity-0 group-hover:opacity-100'
											}`}
										/>
										<div className="px-4 py-4 sm:px-5">
											<div className="flex items-start gap-2">
												{p.is_pinned ? (
													<span className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
														<Pin className="h-3 w-3" />
														置顶
													</span>
												) : null}
												<a
													href={`/posts/${p.id}`}
													className="min-w-0 line-clamp-2 text-[16px] font-semibold leading-snug tracking-tight transition-colors hover:text-indigo-600 dark:hover:text-indigo-400"
												>
													{p.title}
												</a>
											</div>

											{excerpt ? (
												<p className="mt-1.5 line-clamp-2 text-[13px] leading-relaxed text-muted-foreground">
													{excerpt}
												</p>
											) : null}

											<div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-muted-foreground">
												<span className="inline-flex min-w-0 items-center gap-1.5">
													{p.author_avatar ? (
														<img
															src={p.author_avatar}
															alt=""
															className="h-5 w-5 rounded-full object-cover"
															loading="lazy"
															referrerPolicy="no-referrer"
														/>
													) : (
														<span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-muted text-[10px] text-muted-foreground">
															{(p.author_name || '匿').slice(0, 1)}
														</span>
													)}
													<span className="truncate">{p.author_name || '匿名'}</span>
												</span>
												<span className="opacity-40">·</span>
												<span className="whitespace-nowrap">{timeAgo(p.created_at)}</span>
												<span className="ml-auto inline-flex items-center gap-3 tabular-nums">
													<span className="inline-flex items-center gap-1">
														<MessageSquare className="h-3.5 w-3.5" />
														{p.comment_count ?? 0}
													</span>
													<span className="inline-flex items-center gap-1">
														<Heart className="h-3.5 w-3.5" />
														{p.like_count ?? 0}
													</span>
												</span>
											</div>
										</div>
									</article>
								);
							})}
						</div>
					)}

					{!loading && !error && totalPages > 1 ? (
						<div className="mt-5 flex items-center justify-between rounded-2xl border bg-card px-4 py-3">
							<Button
								variant="outline"
								size="sm"
								className="h-8 gap-1 rounded-lg text-xs"
								disabled={page <= 1}
								onClick={() => goPage(page - 1)}
							>
								<ChevronLeft className="h-3.5 w-3.5" />
								上一页
							</Button>
							<span className="text-xs tabular-nums text-muted-foreground">
								{page} / {totalPages}
							</span>
							<Button
								variant="outline"
								size="sm"
								className="h-8 gap-1 rounded-lg text-xs"
								disabled={page >= totalPages}
								onClick={() => goPage(page + 1)}
							>
								下一页
								<ChevronRight className="h-3.5 w-3.5" />
							</Button>
						</div>
					) : null}
				</>
			)}
		</PageShell>
	);
}
