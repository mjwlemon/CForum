import { SignJWT, jwtVerify } from 'jose';

const NONCE_TTL = 300; // 5 minutes in seconds
export const TOKEN_TTL = 7 * 24 * 60 * 60; // 7 days

export interface UserPayload {
    id: number;
    role: string;
    email: string;
}

export interface UserProfile {
    id: number;
    email: string;
    username: string;
    avatar_url: string | null;
    role: string | null;
    study_access: number | null;
    totp_enabled: number | null;
    email_notifications: number | null;
}

export interface VerifyDetail {
    ok: boolean;
    code?: string;
    user?: UserPayload;
    exp?: number;
    profile?: UserProfile | null;
}

export class Security {
    private env: any;
    private secret: Uint8Array;

    constructor(env: any) {
        this.env = env;
        let secretStr = String(env.JWT_SECRET || '');
        if (!secretStr || secretStr.length < 32) {
            console.warn('JWT_SECRET missing or too short; generating a temporary key. Configure a proper secret to enable authentication and preserve sessions.');
            const arr = crypto.getRandomValues(new Uint8Array(48));
            secretStr = Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
        }
        this.secret = new TextEncoder().encode(secretStr);
    }

    async generateToken(user: UserPayload): Promise<{ token: string; jti: string; expiresAt: number }> {
        const jti = crypto.randomUUID();
        const expiresAt = Math.floor(Date.now() / 1000) + TOKEN_TTL;
        const token = await new SignJWT({ ...user })
            .setProtectedHeader({ alg: 'HS256' })
            .setJti(jti)
            .setIssuedAt()
            .setExpirationTime('7d')
            .sign(this.secret);
        return { token, jti, expiresAt };
    }

    /**
     * 详细校验：区分 token 缺失 / 签名错误 / 已过期 / 会话缺失，
     * 并在「JWT 本身有效但会话记录缺失」时自愈补建会话，避免全站写入被误判为未授权。
     */
    async verifyDetailed(token: string): Promise<VerifyDetail> {
        if (!token) return { ok: false, code: 'NO_TOKEN' };

        let payload: any;
        try {
            const res = await jwtVerify(token, this.secret);
            payload = res.payload;
        } catch (e: any) {
            const c = String((e && (e.code || e.name)) || '');
            if (c.indexOf('EXPIRED') >= 0) return { ok: false, code: 'TOKEN_EXPIRED' };
            return { ok: false, code: 'BAD_TOKEN' };
        }

        const id = payload?.id;
        const role = payload?.role;
        const email = payload?.email;
        const jti = payload?.jti;
        const exp = typeof payload?.exp === 'number' ? payload.exp : 0;

        if (typeof id !== 'number' || !Number.isFinite(id)) return { ok: false, code: 'INVALID_PAYLOAD' };
        if (typeof role !== 'string' || !role) return { ok: false, code: 'INVALID_PAYLOAD' };
        if (typeof email !== 'string' || !email) return { ok: false, code: 'INVALID_PAYLOAD' };
        if (typeof jti !== 'string' || !jti) return { ok: false, code: 'INVALID_PAYLOAD' };

        const now = Math.floor(Date.now() / 1000);
        const session = await this.env.cforum_db
            .prepare('SELECT s.user_id, s.expires_at, u.id AS u_id, u.email AS u_email, u.username AS u_username, u.avatar_url AS u_avatar_url, u.role AS u_role, u.study_access AS u_study_access, u.totp_enabled AS u_totp_enabled, u.email_notifications AS u_email_notifications FROM sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.jti = ?')
            .bind(jti)
            .first();

        if (!session) {
            try {
                const keepUntil = exp || now + TOKEN_TTL;
                await this.env.cforum_db
                    .prepare('INSERT OR REPLACE INTO sessions (jti, user_id, expires_at) VALUES (?, ?, ?)')
                    .bind(jti, id, keepUntil)
                    .run();
                console.warn('[auth] session record recovered', { userId: id });
            } catch (e) {
                console.error('[auth] session recovery failed', e);
                return { ok: false, code: 'NO_SESSION' };
            }
        } else {
            if (Number(session.user_id) !== id) return { ok: false, code: 'SESSION_MISMATCH' };
            if (Number(session.expires_at) <= now) {
                try {
                    const keepUntil = exp || now + TOKEN_TTL;
                    await this.env.cforum_db
                        .prepare('UPDATE sessions SET expires_at = ? WHERE jti = ?')
                        .bind(keepUntil, jti)
                        .run();
                    console.warn('[auth] session expiry repaired', { userId: id });
                } catch (e) {
                    return { ok: false, code: 'SESSION_EXPIRED' };
                }
            }
        }

        if (Math.random() < 0.01) {
            try {
                await this.env.cforum_db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run();
            } catch (e) { /* ignore */ }
        }

        const profile: UserProfile | null = session && session.u_id !== null && session.u_id !== undefined ? {
            id: Number(session.u_id),
            email: String(session.u_email || ''),
            username: String(session.u_username || ''),
            avatar_url: session.u_avatar_url ?? null,
            role: session.u_role !== null && session.u_role !== undefined ? String(session.u_role) : null,
            study_access: session.u_study_access !== null && session.u_study_access !== undefined ? Number(session.u_study_access) : null,
            totp_enabled: session.u_totp_enabled !== null && session.u_totp_enabled !== undefined ? Number(session.u_totp_enabled) : null,
            email_notifications: session.u_email_notifications !== null && session.u_email_notifications !== undefined ? Number(session.u_email_notifications) : null
        } : null;

        return { ok: true, user: { id, role, email }, exp, profile };
    }

    async verifyToken(token: string): Promise<UserPayload | null> {
        const detail = await this.verifyDetailed(token);
        return detail.ok && detail.user ? detail.user : null;
    }

    async validateRequest(request: Request): Promise<{ valid: boolean; error?: string }> {
        const timestamp = request.headers.get('X-Timestamp');
        const nonce = request.headers.get('X-Nonce');

        if (!timestamp || !nonce) {
            if (['POST', 'PUT', 'DELETE'].includes(request.method)) {
                return { valid: false, error: 'Missing security headers' };
            }
            return { valid: true };
        }

        const now = Math.floor(Date.now() / 1000);
        const ts = parseInt(timestamp, 10);

        if (Math.abs(now - ts) > NONCE_TTL) {
            return { valid: false, error: 'Request expired' };
        }

        const existing = await this.env.cforum_db.prepare('SELECT nonce FROM nonces WHERE nonce = ?').bind(nonce).first();
        if (existing) {
            return { valid: false, error: 'Replay detected' };
        }

        await this.env.cforum_db.prepare('INSERT INTO nonces (nonce, expires_at) VALUES (?, ?)').bind(nonce, ts + NONCE_TTL).run();

        if (Math.random() < 0.01) {
            await this.env.cforum_db.prepare('DELETE FROM nonces WHERE expires_at < ?').bind(now).run();
        }

        return { valid: true };
    }

    async logAudit(userId: number | null, action: string, resourceType: string, resourceId: string, details: any, request: Request) {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        await this.env.cforum_db.prepare(
            'INSERT INTO audit_logs (user_id, action, resource_type, resource_id, details, ip_address) VALUES (?, ?, ?, ?, ?, ?)'
        ).bind(userId, action, resourceType, resourceId, JSON.stringify(details), ip).run();
    }
}
