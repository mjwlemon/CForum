import * as React from 'react';
import { PageShell } from '@/components/page-shell';
import { Button } from '@/components/ui/button';
import { apiFetch, formatDate, getSecurityHeaders } from '@/lib/api';
import { getUser } from '@/lib/auth';
import { Check, Inbox, Mail, MailOpen, Trash2 } from 'lucide-react';

type Message = {
	id: number;
	from_user_id: number | null;
	from_name: string | null;
	kind: string | null;
	title: string | null;
	content: string;
	contact: string | null;
	is_read: number;
	created_at: string;
};

export function MessagesPage() {
	const user = React.useMemo(() => getUser(), []);
	const [items, setItems] = React.useState<Message[]>([]);
	const [loading, setLoading] = React.useState(true);
	const [error, setError] = React.useState('');
	const [busyId, setBusyId] = React.useState<number | null>(null);

	const load = React.useCallback(async () => {
		try {
			setError('');
			const list = await apiFetch<Message[]>('/messages', { headers: getSecurityHeaders('GET', null) });
			setItems(Array.isArray(list) ? list : []);
		} catch (e: any) {
			setError(String(e?.message || e));
		} finally {
			setLoading(false);
		}
	}, []);

	React.useEffect(() => {
		if (user) void load();
		else setLoading(false);
	}, [user, load]);

	async function markRead(id: number) {
		setBusyId(id);
		try {
			await apiFetch(`/messages/${id}/read`, { method: 'POST', headers: getSecurityHeaders('POST') });
			setItems((prev) => prev.map((m) => (m.id === id ? { ...m, is_read: 1 } : m)));
		} catch (e: any) {
			setError(String(e?.message || e));
		} finally {
			setBusyId(null);
		}
	}

	async function markAllRead() {
		setBusyId(-1);
		try {
			await apiFetch('/messages/read-all', { method: 'POST', headers: getSecurityHeaders('POST') });
			setItems((prev) => prev.map((m) => ({ ...m, is_read: 1 })));
		} catch (e: any) {
			setError(String(e?.message || e));
		} finally {
			setBusyId(null);
		}
	}

	async function remove(id: number) {
		setBusyId(id);
		try {
			await apiFetch(`/messages/${id}`, { method: 'DELETE', headers: getSecurityHeaders('DELETE') });
			setItems((prev) => prev.filter((m) => m.id !== id));
		} catch (e: any) {
			setError(String(e?.message || e));
		} finally {
			setBusyId(null);
		}
	}

	const unread = items.filter((m) => !m.is_read).length;

	return (
		<PageShell>
			<div className="mb-5 flex flex-wrap items-end justify-between gap-3">
				<div>
					<h1 className="text-xl font-bold tracking-tight sm:text-2xl">消息</h1>
					<p className="mt-1 text-[13px] text-muted-foreground">
						{loading
							? '加载中…'
							: error
								? '加载失败'
								: items.length === 0
									? '还没有消息'
									: `共 ${items.length} 条${unread > 0 ? ` · ${unread} 条未读` : ''}`}
					</p>
				</div>
				{unread > 0 ? (
					<Button
						variant="outline"
						size="sm"
						className="h-8 gap-1.5 rounded-lg text-xs"
						onClick={markAllRead}
						disabled={busyId === -1}
					>
						<Check className="h-3.5 w-3.5" />
						全部标为已读
					</Button>
				) : null}
			</div>

			{!user ? (
				<div className="rounded-2xl border border-dashed px-6 py-14 text-center text-[13px] text-muted-foreground">
					登录后才能查看消息，
					<a href="/login" className="font-medium text-foreground underline underline-offset-2">
						去登录
					</a>
				</div>
			) : error ? (
				<div className="rounded-xl border border-rose-500/30 bg-rose-500/5 px-4 py-3 text-[13px] text-rose-500">{error}</div>
			) : loading ? (
				<div className="space-y-3">
					{[0, 1, 2].map((i) => (
						<div key={i} className="h-[104px] animate-pulse rounded-2xl border bg-card" />
					))}
				</div>
			) : items.length === 0 ? (
				<div className="rounded-2xl border border-dashed px-6 py-14 text-center text-[13px] text-muted-foreground">
					<Inbox className="mx-auto mb-3 h-8 w-8 opacity-40" />
					还没有收到消息。访客在版块页提交的建议会出现在这里。
				</div>
			) : (
				<div className="space-y-3">
					{items.map((m) => (
						<article
							key={m.id}
							className={
								'rounded-2xl border bg-card p-4 transition ' +
								(m.is_read ? 'border-border/70' : 'border-indigo-500/35 shadow-sm shadow-indigo-500/5')
							}
						>
							<header className="flex flex-wrap items-center gap-2">
								<span className={m.is_read ? 'text-muted-foreground' : 'text-indigo-500'}>
									{m.is_read ? <MailOpen className="h-4 w-4" /> : <Mail className="h-4 w-4" />}
								</span>
								<span className="text-[13.5px] font-semibold">{m.from_name || '匿名访客'}</span>
								<span className="rounded-full border bg-muted/40 px-2 py-0.5 text-[10.5px] text-muted-foreground">
									{m.kind === 'suggest' ? '建议' : '消息'}
								</span>
								{!m.is_read ? (
									<span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-[10.5px] font-medium text-indigo-500">未读</span>
								) : null}
								<span className="ml-auto text-[11.5px] text-muted-foreground">{formatDate(m.created_at)}</span>
							</header>

							<div className="mt-2.5 whitespace-pre-wrap break-words text-[13.5px] leading-relaxed">{m.content}</div>

							{m.contact ? (
								<div className="mt-2 text-[12px] text-muted-foreground">
									联系方式：<span className="text-foreground">{m.contact}</span>
								</div>
							) : null}

							<footer className="mt-3 flex items-center gap-2">
								{!m.is_read ? (
									<Button
										variant="outline"
										size="sm"
										className="h-7 gap-1 rounded-md px-2 text-[11.5px]"
										onClick={() => markRead(m.id)}
										disabled={busyId === m.id}
									>
										<MailOpen className="h-3 w-3" />
										标为已读
									</Button>
								) : null}
								<Button
									variant="ghost"
									size="sm"
									className="h-7 gap-1 rounded-md px-2 text-[11.5px] text-muted-foreground hover:text-destructive"
									onClick={() => remove(m.id)}
									disabled={busyId === m.id}
								>
									<Trash2 className="h-3 w-3" />
									删除
								</Button>
							</footer>
						</article>
					))}
				</div>
			)}
		</PageShell>
	);
}
