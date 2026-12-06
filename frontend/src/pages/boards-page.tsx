import * as React from 'react';

import { PageShell } from '@/components/page-shell';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger
} from '@/components/ui/dialog';
import { TurnstileWidget } from '@/components/turnstile';
import { useConfig } from '@/hooks/use-config';
import { apiFetch, formatDate, getSecurityHeaders, type Category, type Post } from '@/lib/api';
import { ArrowUpRight, Folder, MessageSquare, MessageSquarePlus } from 'lucide-react';

type BoardStat = { total: number; latest: Post | null };

const TONES = [
	'from-indigo-500 to-violet-600',
	'from-sky-500 to-blue-600',
	'from-emerald-500 to-teal-600',
	'from-amber-500 to-orange-600',
	'from-rose-500 to-pink-600',
	'from-fuchsia-500 to-purple-600'
];

async function loadStat(id: string | number): Promise<[string, BoardStat]> {
	try {
		const key = encodeURIComponent(String(id));
		const res = await fetch(`/api/posts?limit=1&offset=0&category_id=${key}&sort_by=time&sort_dir=desc`);
		if (!res.ok) return [String(id), { total: 0, latest: null }];
		const data: any = await res.json();
		const posts: Post[] = Array.isArray(data) ? data : data?.posts || [];
		const total = Array.isArray(data) ? posts.length : Number(data?.total || 0);
		return [String(id), { total, latest: posts[0] || null }];
	} catch {
		return [String(id), { total: 0, latest: null }];
	}
}

export function BoardsPage() {
	const [categories, setCategories] = React.useState<Category[]>([]);
	const [stats, setStats] = React.useState<Record<string, BoardStat>>({});
	const [totalAll, setTotalAll] = React.useState<number | null>(null);
	const [loading, setLoading] = React.useState(true);
	const [error, setError] = React.useState('');
	const { config } = useConfig();
	const [suggestOpen, setSuggestOpen] = React.useState(false);
	const [suggestContent, setSuggestContent] = React.useState('');
	const [suggestContact, setSuggestContact] = React.useState('');
	const [suggestSending, setSuggestSending] = React.useState(false);
	const [suggestError, setSuggestError] = React.useState('');
	const [suggestOk, setSuggestOk] = React.useState(false);
	const [turnstileToken, setTurnstileToken] = React.useState('');
	const [turnstileResetKey, setTurnstileResetKey] = React.useState(0);
	const turnstileActive = !!config?.turnstile_enabled && !!config?.turnstile_site_key;

	async function submitSuggestion() {
		const text = suggestContent.trim();
		if (text.length < 4) {
			setSuggestError('内容太短，请多写几个字');
			return;
		}
		setSuggestSending(true);
		setSuggestError('');
		setSuggestOk(false);
		try {
			await apiFetch<any>('/suggest', {
				method: 'POST',
				headers: getSecurityHeaders('POST'),
				body: JSON.stringify({
					content: text,
					contact: suggestContact.trim(),
					page: window.location.pathname + window.location.search,
					'cf-turnstile-response': turnstileToken
				})
			});
			setSuggestOk(true);
			setSuggestContent('');
			setSuggestContact('');
			setTurnstileToken('');
			setTurnstileResetKey((k) => k + 1);
			setTimeout(() => setSuggestOpen(false), 1400);
		} catch (e: any) {
			setSuggestError(String(e?.message || e));
			setTurnstileResetKey((k) => k + 1);
		} finally {
			setSuggestSending(false);
		}
	}

	React.useEffect(() => {
		let alive = true;

		(async () => {
			try {
				const list = await apiFetch<Category[]>('/categories');
				if (!alive) return;
				setCategories(list);

				const pairs = await Promise.all([...list.map((c) => loadStat(c.id)), loadStat('uncategorized')]);
				if (!alive) return;
				setStats(Object.fromEntries(pairs));
			} catch (e: any) {
				if (alive) setError(String(e?.message || e));
			} finally {
				if (alive) setLoading(false);
			}

			try {
				const res = await fetch('/api/posts?limit=1&offset=0&sort_by=time&sort_dir=desc');
				const data: any = await res.json();
				const total = Array.isArray(data) ? data.length : Number(data?.total || 0);
				if (alive) setTotalAll(total);
			} catch {
				/* 总数拿不到就不显示，不影响主体 */
			}
		})();

		return () => {
			alive = false;
		};
	}, []);

	const uncategorized = stats['uncategorized'];

	return (
		<PageShell>
			<div className="mb-5 flex flex-wrap items-end justify-between gap-3">
				<div>
					<h1 className="text-xl font-bold tracking-tight sm:text-2xl">版块</h1>
					<p className="mt-1 text-[13px] text-muted-foreground">
						共 {categories.length} 个版块
						{categories.length > 0 && totalAll !== null ? ` · 全部 ${totalAll} 篇主题` : ''}
					</p>
				</div>
				<div className="flex items-center gap-3">
					<a href="/#feed" className="text-[13px] text-muted-foreground transition hover:text-foreground">
						浏览全部主题 →
					</a>
					<Dialog
						open={suggestOpen}
						onOpenChange={(v) => {
							setSuggestOpen(v);
							if (!v) {
								setSuggestError('');
								setSuggestOk(false);
							}
						}}
					>
						<DialogTrigger asChild>
							<Button variant="outline" size="sm" className="h-8 gap-1.5 rounded-lg text-xs">
								<MessageSquarePlus className="h-3.5 w-3.5" />
								提建议
							</Button>
						</DialogTrigger>
						<DialogContent className="max-w-md">
							<DialogHeader>
								<DialogTitle className="text-[17px]">给站长提建议</DialogTitle>
								<DialogDescription className="text-[12.5px]">
									想加版块、想改功能，或者遇到 bug，都可以写在这里，会直接发到站长的站内信箱。
								</DialogDescription>
							</DialogHeader>
							<div className="space-y-3">
								<div className="space-y-1.5">
									<Label htmlFor="suggest-content" className="text-xs text-muted-foreground">
										建议内容
									</Label>
									<Textarea
										id="suggest-content"
										value={suggestContent}
										onChange={(e) => setSuggestContent(e.target.value)}
										rows={6}
										maxLength={2000}
										placeholder="想加什么版块？哪里的体验不好？"
									/>
									<div className="text-right text-[11px] text-muted-foreground">{suggestContent.length}/2000</div>
								</div>
								<div className="space-y-1.5">
									<Label htmlFor="suggest-contact" className="text-xs text-muted-foreground">
										联系方式（可选）
									</Label>
									<Input
										id="suggest-contact"
										value={suggestContact}
										onChange={(e) => setSuggestContact(e.target.value)}
										maxLength={120}
										placeholder="邮箱 / QQ / 其他"
									/>
								</div>
								{turnstileActive ? (
									<TurnstileWidget
										enabled
										siteKey={config?.turnstile_site_key || ''}
										onToken={setTurnstileToken}
										resetKey={turnstileResetKey}
									/>
								) : null}
								{suggestError ? <div className="text-xs text-destructive">{suggestError}</div> : null}
								{suggestOk ? <div className="text-xs text-emerald-500">已发送到站长信箱，感谢！</div> : null}
							</div>
							<DialogFooter className="mt-3 gap-2">
								<Button
									variant="outline"
									size="sm"
									onClick={() => setSuggestOpen(false)}
									disabled={suggestSending}
								>
									取消
								</Button>
								<Button
									size="sm"
									onClick={submitSuggestion}
									disabled={suggestSending || suggestContent.trim().length < 4}
								>
									{suggestSending ? '发送中…' : '提交建议'}
								</Button>
							</DialogFooter>
						</DialogContent>
					</Dialog>
				</div>
			</div>

			{error ? (
				<div className="rounded-xl border border-rose-500/30 bg-rose-500/5 px-4 py-3 text-[13px] text-rose-500">{error}</div>
			) : loading ? (
				<div className="grid gap-3 sm:grid-cols-2">
					{[0, 1, 2, 3].map((i) => (
						<div key={i} className="h-[96px] animate-pulse rounded-2xl border bg-card" />
					))}
				</div>
			) : categories.length === 0 ? (
				<div className="rounded-2xl border border-dashed px-6 py-14 text-center text-[13px] text-muted-foreground">
					还没有创建版块，去后台加一个吧
				</div>
			) : (
				<div className="grid gap-3 sm:grid-cols-2">
					{categories.map((c, i) => (
						<BoardCard
							key={c.id}
							id={String(c.id)}
							name={c.name}
							tone={TONES[i % TONES.length]}
							stat={stats[String(c.id)]}
						/>
					))}
					{uncategorized && uncategorized.total > 0 ? (
						<BoardCard
							id="uncategorized"
							name="未分类"
							tone="from-slate-500 to-slate-700"
							stat={uncategorized}
						/>
					) : null}
				</div>
			)}
		</PageShell>
	);
}

function BoardCard({ id, name, tone, stat }: { id: string; name: string; tone: string; stat?: BoardStat }) {
	const latest = stat?.latest || null;
	const total = stat?.total || 0;

	return (
		<a
			href={`/?category_id=${encodeURIComponent(id)}`}
			className="group relative overflow-hidden rounded-2xl border bg-card p-4 transition hover:-translate-y-0.5 hover:border-indigo-500/30 hover:shadow-md hover:shadow-indigo-500/5"
		>
			<div className="flex items-start gap-3">
				<span className={`grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-gradient-to-br ${tone} text-white shadow-sm`}>
					<Folder className="h-5 w-5" />
				</span>

				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-2">
						<h3 className="truncate text-[15px] font-semibold">{name}</h3>
						<span className="shrink-0 rounded-full border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
							{total}
						</span>
					</div>
					<p className="mt-1.5 truncate text-[12.5px] text-muted-foreground">
						{latest ? latest.title : '还没有主题，来发第一帖'}
					</p>
					<div className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
						<MessageSquare className="h-3 w-3 shrink-0" />
						<span className="truncate">
							{latest ? `${latest.author_name || '匿名'} · ${formatDate(latest.created_at)}` : '暂无动态'}
						</span>
					</div>
				</div>

				<ArrowUpRight className="mt-1 h-4 w-4 shrink-0 text-muted-foreground opacity-0 transition group-hover:opacity-100" />
			</div>
		</a>
	);
}
