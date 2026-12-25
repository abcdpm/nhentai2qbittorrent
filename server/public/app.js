/* nHentai 下载服务 —— 前端逻辑（零依赖） */
(function () {
    'use strict';

    const $ = (sel) => document.querySelector(sel);
    const $$ = (sel) => Array.from(document.querySelectorAll(sel));

    const state = {
        apiKey: localStorage.getItem('nhServerKey') || '',
        settings: null,
        tasks: [],
        counts: {},
        paused: false,
        logSeq: 0,
        filter: '',
        page: 1,
        history: [],
        view: 'tasks',
        connected: false
    };

    const VIEW_META = {
        tasks: ['下载队列', '后台自动排队下载 · 完整性校验 · 超时重传 · 多 CDN 轮询'],
        history: ['历史下载记录', '所有历史下载 gid 数据 · 支持本地 JSON 备份 / 导入'],
        ads: ['广告清理', '上传本地压缩包 → 自动识别末尾广告页 → 下载干净包（缓存 7 天）'],
        'ads-library': ['广告图库', '已收集的汉化组广告图指纹 · 命中过的本子 · 一键屏蔽'],
        settings: ['下载设置', '间隔、并发、超时重传、WebP 转换与源站适配'],
        keys: ['API 密钥', '生成 / 吊销访问密钥，防止公网骚扰'],
        logs: ['运行日志', '服务实时运行状态'],
        about: ['使用说明', '快速上手与 API 示例']
    };

    const FILTER_LABELS = {
        '': '全部', queued: '排队中', downloading: '下载中', completed: '已完成',
        completed_with_errors: '部分失败', failed: '失败', cancelled: '已取消'
    };
    const PAGE_SIZE = 20;

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    /** ISO 时间 → 浏览器本地时间（"2026/10/17 19:49:19" 格式，统一按本地时区显示，不再显示 UTC） */
    function fmtLocalTime(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        return isNaN(d.getTime()) ? String(iso) : d.toLocaleString('zh-CN', { hour12: false });
    }

    /* ---------- 页面内确认弹窗（替代浏览器原生 confirm）---------- */
    function showConfirm({ title = '确认操作', message = '', okText = '确定', danger = true, icon = '🗑️' } = {}) {
        return new Promise((resolve) => {
            const mask = $('#confirm-mask');
            $('#confirm-title').textContent = title;
            $('#confirm-message').innerHTML = message;
            $('#confirm-icon').textContent = icon;
            const okBtn = $('#confirm-ok');
            okBtn.textContent = okText;
            okBtn.className = 'btn ' + (danger ? 'danger' : 'primary');
            mask.classList.remove('hidden');

            const onKey = (e) => {
                if (e.key === 'Escape') done(false);
                else if (e.key === 'Enter') done(true);
            };
            const done = (v) => {
                mask.classList.add('hidden');
                document.removeEventListener('keydown', onKey);
                resolve(v);
            };
            document.addEventListener('keydown', onKey);
            $('#confirm-cancel').onclick = () => done(false);
            okBtn.onclick = () => done(true);
            mask.onclick = (e) => { if (e.target === mask) done(false); };
            okBtn.focus();
        });
    }

    function toast(msg, type = '') {
        const wrap = $('#toast-wrap');
        const el = document.createElement('div');
        el.className = 'toast ' + type;
        el.innerHTML = msg;
        wrap.appendChild(el);
        setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 320); }, 3200);
    }

    // API 基址：兼容根路径与子路径部署（如 https://example.com/nhentai/）
    const API_BASE = (() => {
        const p = location.pathname.replace(/[^/]*$/, '');
        return p.endsWith('/') ? p : p + '/';
    })();

    async function api(path, options = {}) {
        const res = await fetch(API_BASE + String(path).replace(/^\/+/, ''), {
            method: options.method || 'GET',
            headers: Object.assign({ 'X-API-Key': state.apiKey }, options.body ? { 'Content-Type': 'application/json' } : {}),
            body: options.body ? JSON.stringify(options.body) : undefined
        });
        let data = {};
        try { data = await res.json(); } catch (e) { /* 非 JSON */ }
        if (res.status === 401) throw Object.assign(new Error(data.error || '密钥无效'), { auth: true });
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
    }

    /* ---------- 登录门（SSO 主入口 / 账号密码备用）---------- */
    function showGate() {
        $('#gate').classList.remove('hidden');
        $('#app').classList.add('hidden');
    }

    function showApp() {
        $('#gate').classList.add('hidden');
        $('#app').classList.remove('hidden');
    }

    function forceLocalLogin() {
        return /(^|[?&])login=local(&|$)/.test(location.search);
    }

    /** 登录门初始化：OIDC 启用后自动隐藏账号密码入口（备用登录入口不在页面暴露），打开首页自动跳转 SSO */
    async function initGate(autoSso = true) {
        let oidc = false;
        try {
            const cfg = await api('/api/auth/config');
            oidc = !!cfg.oidc;
        } catch (e) { /* 拉取失败按备用登录显示 */ }
        const forceLocal = forceLocalLogin();
        $('#gate-sso').classList.toggle('hidden', !oidc);
        $('#gate-local-wrap').classList.toggle('hidden', oidc && !forceLocal);
        $('#gate-sub').textContent = oidc ? '使用单点登录（SSO）进入控制台' : '使用账号密码登录以进入控制台';
        $('#gate-help').innerHTML = oidc
            ? (forceLocal
                ? '正在使用备用登录（账号密码）。首次使用？密码在服务启动日志或 <code>server/data/INITIAL_PASSWORD.txt</code>'
                : '已启用 SSO 单点登录；账号密码为备用登录（入口不在页面展示，仅供管理员在 SSO 不可用时使用）')
            : '首次使用？账号密码在服务启动日志中打印，或查看 <code>server/data/INITIAL_PASSWORD.txt</code>；API / 油猴脚本调用仍使用 <code>X-API-Key</code>';
        const err = new URLSearchParams(location.search).get('error');
        if (err) $('#gate-error').textContent = err;
        // 打开首页自动跳转 SSO（备用登录仅通过隐藏入口进入，页面不展示）
        if (oidc && !forceLocal && autoSso) {
            $('#gate-sub').textContent = '正在跳转 SSO 单点登录…';
            window.location.href = API_BASE + 'auth/oidc/login';
        }
    }

    async function loginWithPassword() {
        const username = $('#gate-user').value.trim();
        const password = $('#gate-pass').value;
        if (!username || !password) { $('#gate-error').textContent = '请输入用户名和密码'; return; }
        try {
            await api('/api/auth/login', { method: 'POST', body: { username, password } });
            $('#gate-error').textContent = '';
            $('#gate-pass').value = '';
            await enterApp();
        } catch (e) {
            $('#gate-error').textContent = e.auth ? '用户名或密码错误' : ('登录失败：' + e.message);
        }
    }

    async function enterApp() {
        try {
            const s = await api('/api/stats');
            state.connected = true;
            showApp();
            $('#ver-text').textContent = s.version || '1.0.0';
            refreshAll();
        } catch (e) {
            if (e.auth) { await initGate(); showGate(); return; }
            $('#gate-error').textContent = '连接失败：' + e.message;
            showGate();
        }
    }

    /* ---------- 视图切换 ---------- */
    function switchView(view) {
        state.view = view;
        $$('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === view));
        $$('.view').forEach(v => v.classList.add('hidden'));
        const el = $('#view-' + view);
        if (el) el.classList.remove('hidden');
        $('#view-title').textContent = VIEW_META[view][0];
        $('#view-sub').textContent = VIEW_META[view][1];
        if (view === 'settings') loadSettings();
        if (view === 'history') loadHistory();
        if (view === 'keys') loadKeys();
        if (view === 'ads') loadAdsJobs();
        if (view === 'ads-library') loadAdsLibrary();
        if (view === 'logs') { state.logSeq = 0; $('#log-list').innerHTML = ''; loadLogs(); }
    }

    /* ---------- 统计与任务渲染 ---------- */
    const STATUS_TEXT = {
        queued: '排队中', downloading: '下载中', finalizing: '收尾中', completed: '已完成',
        completed_with_errors: '部分失败', failed: '失败', cancelled: '已取消'
    };

    function renderChips(s) {
        const c = s.counts || {};
        // 统计数字直接显示在各过滤按钮右侧（按类别着色）
        $$('#task-filters .chip-btn').forEach(b => {
            const key = b.dataset.filter || 'total';
            // 「下载中」计数把收尾中（压缩/上传）的任务也算进去，避免数字跳动
            const n = key === 'downloading'
                ? (c.downloading || 0) + (c.finalizing || 0)
                : (c[key] || 0);
            const cls = key === 'total' ? 'all' : key;
            b.innerHTML = `${FILTER_LABELS[b.dataset.filter] || ''} <span class="chip-count c-${cls}${n ? '' : ' zero'}">${n}</span>`;
        });
        state.paused = !!s.paused;
        $('#btn-pause').textContent = s.paused ? '▶ 继续队列' : '⏸ 暂停队列';
    }

    function renderTasks() {
        const list = $('#task-list');
        const order = { downloading: 0, queued: 1 };
        const filtered = state.tasks
            .filter(t => {
                if (!state.filter) return true;
                if (t.status === state.filter) return true;
                // 「下载中」过滤同时包含收尾中的任务（下载已完成、正在压缩/上传）
                return state.filter === 'downloading' && t.status === 'finalizing';
            })
            .sort((a, b) => {
                const oa = order[a.status] === undefined ? 2 : order[a.status];
                const ob = order[b.status] === undefined ? 2 : order[b.status];
                if (oa !== ob) return oa - ob;
                return String(b.createdAt).localeCompare(String(a.createdAt));
            });

        $('#tasks-summary').textContent = `共 ${state.tasks.length} 个任务`;

        // 分页
        const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
        if (state.page > totalPages) state.page = totalPages;
        if (state.page < 1) state.page = 1;
        const slice = filtered.slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);

        if (filtered.length === 0) {
            list.innerHTML = `<div class="empty">暂无任务<br><span class="small">在 nHentai 页面勾选本子后点「推送到下载服务」，任务会自动排队下载</span></div>`;
            renderPager(1, 1, 0);
            return;
        }

        list.innerHTML = slice.map(t => {
            const total = t.total || (t.pages ? t.pages.length : 0) || 0;
            const done = t.done || 0;
            const pct = total > 0 ? Math.round((done / total) * 100) : (t.status === 'completed' ? 100 : 0);
            const barClass = t.status === 'completed' ? 'ok' : (t.status === 'failed' || t.status === 'completed_with_errors' ? 'err' : '');
            const actions = [];
            if (t.status === 'queued' || t.status === 'downloading') actions.push(`<button class="btn small danger" data-act="cancel" data-id="${t.id}">取消</button>`);
            if (['failed', 'cancelled', 'completed_with_errors'].includes(t.status)) {
                // 快速跳转到该本的 nHentai 页面（元数据类失败的推荐恢复路径：打开页面由脚本自动补挂 meta/重新推送）
                const isMetaErr = /元数据/.test(String(t.error || ''));
                actions.push(`<button class="btn small ghost" data-act="open" data-gid="${esc(t.gid)}">${isMetaErr ? '🌐 去 nHentai 补元数据' : '🌐 nHentai 页面'}</button>`);
                actions.push(`<button class="btn small" data-act="retry" data-id="${t.id}">重试</button>`);
            }
            if (t.adsRemoved) {
                actions.push(`<button class="btn small ghost" data-act="ads-rollback" data-id="${t.id}" title="恢复被移除的广告页并重新压缩/重传">↩ 回滚广告</button>`);
                actions.push(`<button class="btn small ghost" data-act="ads-redownload" data-id="${t.id}" title="删除记录并整本重新下载（识别错误时用）">🔄 重下</button>`);
            }
            if (t.status !== 'downloading') actions.push(`<button class="btn small ghost" data-act="remove" data-id="${t.id}">删除</button>`);

            return `
            <div class="task" data-id="${t.id}">
                <div class="task-head">
                    <div style="min-width:0">
                        <div class="task-title">${esc(t.title)}</div>
                        <div class="task-meta">
                            <span>GID: <a class="gid-link" href="https://nhentai.net/g/${esc(t.gid)}/" target="_blank" rel="noopener" title="打开 nHentai 页面"><code>${esc(t.gid)}</code> ↗</a></span>
                            <span>目录: <code>${esc(t.folder)}</code></span>
                            ${t.downloadedBytes ? `<span>已下载 ${formatBytes(t.downloadedBytes)}</span>` : ''}
                            ${t.convertedToWebp ? '<span>WebP ✓</span>' : ''}
                            ${t.zipFile ? `<span>📦 ZIP ✓${t.zipBytes ? ' ' + formatBytes(t.zipBytes) : ''}${t.zipDeletedAfterLrr ? '（已上传 LRR，本地已删除）' : ''}</span>` : ''}
                            ${t.adsRemoved ? `<span title="已自动移除，备份在 _ads/ 可回滚">🧹 已移除 ${t.adsRemoved} 页广告</span>` : ''}
                            ${!t.adsRemoved && t.adsScan && t.adsScan.candidate && t.adsScan.candidate.length
                                ? `<span title="detect 模式：仅标记未删除">🔍 疑似 ${t.adsScan.candidate.length} 页广告</span>` : ''}
                            ${t.startedAt ? `<span>开始 ${esc(fmtLocalTime(t.startedAt))}</span>` : ''}
                        </div>
                    </div>
                    <div class="task-actions">
                        <span class="badge ${t.status}">${STATUS_TEXT[t.status] || t.status}</span>
                        ${actions.join('')}
                    </div>
                </div>
                <div class="progress"><div class="progress-bar ${barClass}" style="width:${pct}%"></div></div>
                <div class="task-foot">
                    <span>${done}${total ? ' / ' + total : ''} 页${t.failed ? ` · 失败 ${t.failed}` : ''}</span>
                    <span>${pct}%${t.error ? ` · <span class="task-error">${esc(t.error)}</span>` : ''}</span>
                </div>
            </div>`;
        }).join('');
        renderPager(state.page, totalPages, filtered.length);
    }

    function renderPager(page, totalPages, total) {
        const el = $('#task-pager');
        if (totalPages <= 1) {
            el.innerHTML = total ? `<span class="muted small">共 ${total} 条</span>` : '';
            return;
        }
        el.innerHTML = `
            <button class="btn small" data-page="prev" ${page <= 1 ? 'disabled' : ''}>‹ 上一页</button>
            <span class="muted small">第 ${page} / ${totalPages} 页 · 共 ${total} 条</span>
            <button class="btn small" data-page="next" ${page >= totalPages ? 'disabled' : ''}>下一页 ›</button>
        `;
    }

    function formatBytes(n) {
        if (!n) return '0 B';
        const u = ['B', 'KB', 'MB', 'GB', 'TB'];
        let i = 0, v = n;
        while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
        return v.toFixed(v >= 10 || i === 0 ? 0 : 1) + ' ' + u[i];
    }

    async function refreshAll() {
        try {
            const [s, t] = await Promise.all([api('/api/stats'), api('/api/tasks')]);
            state.connected = true;
            $('#conn-status').classList.remove('off');
            $('#conn-text').textContent = '已连接';
            renderChips(s);
            state.tasks = t.tasks || [];
            state.counts = t.counts || {};
            renderTasks();
            if (state.view === 'logs') loadLogs();
        } catch (e) {
            if (e.auth) { showGate(); return; }
            state.connected = false;
            $('#conn-status').classList.add('off');
            $('#conn-text').textContent = '连接失败';
        }
    }

    async function taskAction(act, id) {
        try {
            if (act === 'ads-redownload') {
                const t = state.tasks.find(x => x.id === id) || {};
                const ok = await showConfirm({
                    title: '回滚并整本重新下载', icon: '🔄', okText: '重新下载',
                    message: `删除《${esc(t.title || t.gid || id)}》的现有记录与本地压缩包，并重新排队下载（含广告识别）。<br><span class="muted small">适用于识别错误需要彻底重来的情况；该本子会加入白名单；若已上传 LANraragi，重下成功上传后会自动删除旧版本</span>`
                });
                if (!ok) return;
                try {
                    const r = await api('/api/ads/rollback', {
                        method: 'POST',
                        body: { taskId: id, actions: ['redownload'] }
                    });
                    toast(r.redownload && r.redownload.added ? '已重新排队下载' : '该本已在队列中', 'ok');
                    refreshAll();
                } catch (e) {
                    toast('重新下载失败：' + esc(e.message), 'err');
                }
                return;
            }
            if (act === 'ads-rollback') {
                const t = state.tasks.find(x => x.id === id) || {};
                const ok = await showConfirm({
                    title: '回滚广告页移除', icon: '↩️', okText: '回滚',
                    message: `恢复《${esc(t.title || t.gid || id)}》被移除的广告页，并重新压缩${t.lrrUploaded ? '、删除 LANraragi 旧版本并重传' : ''}。<br><span class="muted small">该本子会加入白名单，以后不再自动处理</span>`
                });
                if (!ok) return;
                const r = await api('/api/ads/rollback', {
                    method: 'POST',
                    body: { taskId: id, actions: ['restore', 'rezip', 'lrrReplace'] }
                });
                const parts = [`已恢复 ${(r.restored || []).length} 页`];
                if (r.rezip) parts.push(`重新压缩 ${r.rezip.entries} 条目`);
                if (r.lrr && r.lrr.uploaded) parts.push('已重传 LANraragi');
                else if (r.lrr && r.lrr.deleted) parts.push('已删除 LRR 旧版本');
                toast(parts.join('，'), 'ok');
                refreshAll();
                return;
            }
            if (act === 'cancel') await api('/api/tasks/' + id + '/cancel', { method: 'POST' });
            else if (act === 'retry') await api('/api/tasks/' + id + '/retry', { method: 'POST' });
            else if (act === 'remove') await api('/api/tasks/' + id, { method: 'DELETE' });
            toast('操作成功', 'ok');
            refreshAll();
        } catch (e) {
            toast('操作失败：' + esc(e.message), 'err');
        }
    }

    /* ---------- 广告清理（本地 zip 上传） ---------- */
    async function apiUploadZip(file) {
        const url = API_BASE + 'api/ads/jobs?name=' + encodeURIComponent(file.name || 'upload.zip');
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'X-API-Key': state.apiKey, 'Content-Type': 'application/zip' },
            body: file
        });
        let data = {};
        try { data = await res.json(); } catch (e) { /* 非 JSON */ }
        if (res.status === 401) throw Object.assign(new Error(data.error || '密钥无效'), { auth: true });
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
    }

    /** 需要 API Key 的图片/文件 → blob URL（供 <img> / 下载使用） */
    async function authedBlobUrl(path) {
        const res = await fetch(API_BASE + String(path).replace(/^\/+/, ''), {
            headers: { 'X-API-Key': state.apiKey },
            cache: 'no-store'          // 避免浏览器复用早期 404 缓存
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return URL.createObjectURL(await res.blob());
    }

    async function downloadAuthed(path, filename) {
        const url = await authedBlobUrl(path);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    async function loadAdsJobs() {
        try {
            const d = await api('/api/ads/jobs');
            const jobs = d.jobs || [];
            const box = $('#ads-job-list');
            if (!jobs.length) { box.innerHTML = '<div class="muted small">暂无任务</div>'; return; }
            box.innerHTML = jobs.map(j => `
                <div class="ads-job-row" data-job="${esc(j.id)}">
                    <div style="min-width:0">
                        <div class="task-title">${esc(j.name)}</div>
                        <div class="muted small">
                            ${j.pages} 页 · 疑似广告 ${(j.candidate || []).length} 页
                            ${j.outEntries ? ` · 已生成 ${j.outEntries} 条目` : ''}
                            · 过期 ${esc(fmtLocalTime(j.expiresAt))}
                        </div>
                    </div>
                    <div class="task-actions">
                        <button class="btn small" data-ads="open" data-id="${esc(j.id)}">查看</button>
                        ${j.outFile ? `<button class="btn small primary" data-ads="download" data-id="${esc(j.id)}" data-name="${esc(j.name)}">⬇ 下载</button>` : ''}
                        <button class="btn small ghost" data-ads="delete" data-id="${esc(j.id)}">删除</button>
                    </div>
                </div>`).join('');
        } catch (e) {
            toast('加载清理任务失败：' + esc(e.message), 'err');
        }
    }

    async function openAdsJob(id) {
        try {
            const d = await api('/api/ads/jobs/' + encodeURIComponent(id));
            const job = d.job;
            const pages = job.scanPages || [];
            const known = new Set(job.appliedPages || []);
            const detail = $('#ads-job-detail');
            detail.innerHTML = `
                <div class="card-head-row" style="margin-top:12px;">
                    <div style="min-width:0">
                        <div class="task-title">${esc(job.name)}</div>
                        <div class="muted small">${job.pages} 页 · 判定 ${esc(job.verdict)} · 窗口 ${job.windowSize} 页${job.reason ? ' · ' + esc(job.reason) : ''}</div>
                    </div>
                    <div class="task-actions">
                        <button class="btn small primary" id="btn-ads-apply">应用勾选并生成</button>
                        <button class="btn small" id="btn-ads-download">⬇ 下载干净包</button>
                    </div>
                </div>
                <div class="ads-grid" id="ads-page-grid"></div>`;
            const grid = $('#ads-page-grid');
            grid.innerHTML = pages.map(p => `
                <div class="ads-item ${p.selected ? 'is-ad' : ''}">
                    <img class="ads-thumb" data-page="${p.n}" alt="p${p.n}">
                    <div class="ads-meta">
                        <span>p${p.n} · ${p.w}×${p.h}</span>
                        <span class="${p.score >= 0.8 ? 'tag-ad' : 'muted'}">${Number(p.score).toFixed(2)}</span>
                    </div>
                    <label class="ads-check"><input type="checkbox" data-page="${p.n}" ${p.selected || known.has(p.n) ? 'checked' : ''}> 移除</label>
                </div>`).join('') || '<div class="muted small">窗口内无可疑页（该本子可能没有广告）</div>';

            for (const img of $$('#ads-page-grid .ads-thumb')) {
                authedBlobUrl(`api/ads/jobs/${job.id}/page/${img.dataset.page}`)
                    .then(url => { img.src = url; })
                    .catch(() => { /* 单张失败忽略 */ });
            }

            $('#btn-ads-apply').onclick = async (ev) => {
                const btn = ev.currentTarget;
                const chosen = $$('#ads-page-grid input[type=checkbox]').filter(c => c.checked).map(c => Number(c.dataset.page));
                btn.disabled = true;
                try {
                    await api(`/api/ads/jobs/${job.id}/apply`, { method: 'POST', body: { pages: chosen } });
                    toast(`已生成干净包（移除 ${chosen.length} 页）`, 'ok');
                    openAdsJob(job.id);
                    loadAdsJobs();
                } catch (e) {
                    btn.disabled = false;
                    toast('生成失败：' + esc(e.message), 'err');
                }
            };
            $('#btn-ads-download').onclick = async () => {
                try {
                    await downloadAuthed(
                        `api/ads/jobs/${job.id}/download?which=out`,
                        String(job.name).replace(/\.zip$/i, '') + '_clean.zip'
                    );
                } catch (e) {
                    toast('下载失败（可能还没生成）：' + esc(e.message), 'err');
                }
            };
        } catch (e) {
            toast('打开任务失败：' + esc(e.message), 'err');
        }
    }

    /* ---------- 广告图库：分页 + 缩略图懒加载 ---------- */
    const adsLibState = { page: 1, pageSize: 3, gidGroups: [], canFetch: false, hintLock: false, missing: 0 };
    let adsThumbObserver = null;

    /** 翻页/重渲染前释放旧 blob URL，避免图片内存越攒越多 */
    function releaseAdsThumbs() {
        $$('#ads-lib-grid .ads-thumb').forEach(img => {
            if (img.src && img.src.startsWith('blob:')) { try { URL.revokeObjectURL(img.src); } catch (e) {} img.src = ''; }
        });
    }
    function stopAdsThumbObserver() {
        if (adsThumbObserver) { adsThumbObserver.disconnect(); adsThumbObserver = null; }
    }

    /** 拉取一张缩略图（带鉴权，失败→占位样式 + 提示计数） */
    async function loadAdsThumb(img) {
        try {
            // 用不含 "ads" 的短路径：uBlock 等拦截器常按 URL 关键词拦 /ads/
            const url = await authedBlobUrl(`api/al/preview/${img.dataset.sha1}`);
            if (!img.isConnected) { try { URL.revokeObjectURL(url); } catch (e) {} return; } // 等待期间已翻页：丢弃
            img.src = url;
        } catch (err) {
            adsLibState.missing++;
            img.classList.add('ads-thumb-missing');
            // 不显示"无预览图"文字（破坏美观）：留空 alt，改用图标占位 + 悬停说明
            img.alt = '';
            img.title = '本地无该广告图备份（超过保留期或历史本子）';
            const hint = $('#ads-lib-hint');
            if (hint && adsLibState.canFetch && !adsLibState.hintLock) {
                hint.textContent = `⚠ 本页 ${adsLibState.missing} 张广告图在本地已无备份（历史本子或超过 14 天保留期）—— 点「🔄 补全预览图」可从 nhentai 重新抓取`;
            }
        }
    }

    /** 缩略图懒加载：进入视口前 200px 才请求；老浏览器降级为当前页直接加载（24 张，量可控） */
    function observeAdsThumbs() {
        stopAdsThumbObserver();
        const thumbs = $$('#ads-lib-grid .ads-thumb');
        if (!('IntersectionObserver' in window)) { thumbs.forEach(loadAdsThumb); return; }
        adsThumbObserver = new IntersectionObserver((entries) => {
            for (const en of entries) {
                if (en.isIntersecting) { adsThumbObserver.unobserve(en.target); loadAdsThumb(en.target); }
            }
        }, { rootMargin: '200px 0px' });
        thumbs.forEach(img => adsThumbObserver.observe(img));
    }

    /** gid 卡片：一个本子 + 它关联的全部指纹缩略图（横向滑动槽，不换行、固定行高）；卡片占一整行 */
    function renderGidCard(grp) {
        const sha1s = (grp.sha1s || []);
        const thumbs = sha1s.map(sha1 => `
            <div class="gid-thumb">
                <img class="ads-thumb" data-sha1="${esc(sha1)}" alt="" loading="lazy">
                <label class="ads-pick" title="勾选要屏蔽的误判指纹">
                    <input type="checkbox" data-sha1="${esc(sha1)}">
                </label>
            </div>`).join('');
        return `
            <div class="ads-item gid-card" data-gid="${esc(grp.gid)}">
                <div class="gid-head">
                    <a class="gid-link" href="https://nhentai.net/g/${esc(grp.gid)}/" target="_blank" rel="noopener">本子 <b>${esc(grp.gid)}</b> ↗</a>
                    <div class="gid-head-right">
                        <span class="muted small">${esc(fmtLocalTime(grp.lastSeen))}</span>
                        <button class="btn small ghost gid-pickall" type="button" data-pickall-gid="${esc(grp.gid)}" title="全选 / 再点取消全选本子的全部缩略图">全选</button>
                        <button class="btn small ghost gid-redl" type="button" data-redl-gid="${esc(grp.gid)}">误判广告 重新下载</button>
                    </div>
                </div>
                <div class="gid-thumbs-wrap">
                    <button class="gid-scroll left" type="button" aria-label="向左滚动" hidden>‹</button>
                    <div class="gid-thumbs">${thumbs}</div>
                    <button class="gid-scroll right" type="button" aria-label="向右滚动" hidden>›</button>
                </div>
            </div>`;
    }

    /** 滑动槽箭头：内容横向溢出时才显示（滚到两端各自隐藏） */
    function syncGidScrollArrows() {
        $$('#ads-lib-grid .gid-thumbs-wrap').forEach(wrap => {
            const box = wrap.querySelector('.gid-thumbs');
            if (!box) return;
            const overflow = box.scrollWidth > box.clientWidth + 1;
            const left = wrap.querySelector('.gid-scroll.left');
            const right = wrap.querySelector('.gid-scroll.right');
            if (left) left.hidden = !overflow || box.scrollLeft <= 0;
            if (right) right.hidden = !overflow || box.scrollLeft + box.clientWidth >= box.scrollWidth - 1;
        });
    }

    /** 点击缩略图放大查看（轻量 lightbox：点任意处 / Esc 关闭；同本子内 ←/→ 或按钮切换上一张/下一张） */
    function openAdZoom(img) {
        if (!img) return;
        const group = img.closest('.gid-thumbs');
        const imgs = group ? Array.from(group.querySelectorAll('img.ads-thumb')) : [img];
        let idx = Math.max(0, imgs.indexOf(img));

        const mask = document.createElement('div');
        mask.className = 'ad-zoom';
        mask.innerHTML = ''
            + '<button class="ad-zoom-close" type="button" aria-label="关闭">✕</button>'
            + '<button class="ad-zoom-nav prev" type="button" aria-label="上一张">‹</button>'
            + '<button class="ad-zoom-nav next" type="button" aria-label="下一张">›</button>'
            + '<img alt="">'
            + '<div class="ad-zoom-count"></div>';
        const big = mask.querySelector('img');
        const prevBtn = mask.querySelector('.ad-zoom-nav.prev');
        const nextBtn = mask.querySelector('.ad-zoom-nav.next');
        const counter = mask.querySelector('.ad-zoom-count');
        const multi = imgs.length > 1;
        prevBtn.hidden = !multi;
        nextBtn.hidden = !multi;
        counter.hidden = !multi;

        const sync = () => {
            const cur = imgs[idx];
            if (multi) counter.textContent = `${idx + 1} / ${imgs.length}`;
            if (!cur) return;
            if (cur.src && cur.src.startsWith('blob:')) { big.src = cur.src; return; }
            // 尚未加载（懒加载未触发 / 正在加载）→ 先补载再放大
            loadAdsThumb(cur).then(() => { if (cur.src && cur.src.startsWith('blob:')) big.src = cur.src; });
        };
        const step = (d) => {
            if (!imgs.length) return;
            idx = (idx + d + imgs.length) % imgs.length;
            sync();
        };
        const onKey = (ev) => {
            if (ev.key === 'Escape') { ev.stopPropagation(); close(); }
            else if (ev.key === 'ArrowLeft') { ev.preventDefault(); step(-1); }
            else if (ev.key === 'ArrowRight') { ev.preventDefault(); step(1); }
        };
        const close = () => {
            if (mask.parentNode) mask.parentNode.removeChild(mask);
            document.removeEventListener('keydown', onKey, true);
            document.body.classList.remove('ad-zoom-open');
        };
        prevBtn.addEventListener('click', (e) => { e.stopPropagation(); step(-1); });
        nextBtn.addEventListener('click', (e) => { e.stopPropagation(); step(1); });
        mask.addEventListener('click', close);
        document.addEventListener('keydown', onKey, true);
        document.body.appendChild(mask);
        document.body.classList.add('ad-zoom-open');
        sync();
    }

    /** 页码按钮序列：≤7 页全显；否则 1 … [cur-1, cur, cur+1] … N */
    function pageNumbers(cur, total) {
        if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
        const out = [1];
        const start = Math.max(2, cur - 1);
        const end = Math.min(total - 1, cur + 1);
        if (start > 2) out.push('…');
        for (let i = start; i <= end; i++) out.push(i);
        if (end < total - 1) out.push('…');
        out.push(total);
        return out;
    }

    function renderAdsLibPager() {
        let el = $('#ads-lib-pager');
        if (!el) {
            // 兼容旧版 index.html（没有分页容器）：动态补齐
            el = document.createElement('div');
            el.id = 'ads-lib-pager';
            el.className = 'pager';
            const grid = $('#ads-lib-grid');
            if (grid && grid.parentNode) grid.parentNode.insertBefore(el, grid.nextSibling);
            else return;
        }
        const totalPages = Math.max(1, Math.ceil(adsLibState.gidGroups.length / adsLibState.pageSize));
        const page = adsLibState.page, total = adsLibState.gidGroups.length;
        if (totalPages <= 1) {
            el.innerHTML = total ? `<span class="muted small">共 ${total} 本</span>` : '';
            return;
        }
        const nums = pageNumbers(page, totalPages).map(x => (x === '…'
            ? '<span class="muted small">…</span>'
            : `<button class="btn small${x === page ? ' primary' : ''}" data-page="${x}"${x === page ? ' disabled' : ''}>${x}</button>`)).join('');
        el.innerHTML = `
            <button class="btn small" data-page="prev" ${page <= 1 ? 'disabled' : ''}>‹ 上一页</button>
            <span class="pager-nums">${nums}</span>
            <button class="btn small" data-page="next" ${page >= totalPages ? 'disabled' : ''}>下一页 ›</button>
            <span class="muted small">第 ${page} / ${totalPages} 页 · 共 ${total} 本</span>
        `;
    }

    /** 渲染当前页卡片 + 分页条，并挂上懒加载观察器 */
    function renderAdsLibPage() {
        const grid = $('#ads-lib-grid');
        if (!grid) return;
        releaseAdsThumbs();
        stopAdsThumbObserver();
        adsLibState.missing = 0;
        const totalPages = Math.max(1, Math.ceil(adsLibState.gidGroups.length / adsLibState.pageSize));
        adsLibState.page = Math.min(Math.max(1, adsLibState.page), totalPages);
        const slice = adsLibState.gidGroups.slice((adsLibState.page - 1) * adsLibState.pageSize, adsLibState.page * adsLibState.pageSize);
        grid.innerHTML = slice.map(renderGidCard).join('');
        renderAdsLibPager();
        observeAdsThumbs();
        syncGidScrollArrows();
    }

    async function loadAdsLibrary(opts = {}) {
        try {
            const d = await api('/api/ads/library');
            const lib = d.library || {};
            const items = d.items || [];
            adsLibState.gidGroups = Array.isArray(d.gidGroups) ? d.gidGroups : [];   // 分页/懒加载共用这份数据（gid 聚合视图）
            adsLibState.hintLock = !!opts.hint;  // 外部指定的结果提示优先于缺图提示
            $('#ads-lib-summary').textContent =
                `已确认 ${lib.fingerprintCount || 0} 条 · 疑似 ${lib.pendingCount || 0} 条`
                + ` · 感知哈希 ${lib.phashCount || 0} 条 · 误判屏蔽 ${lib.blocklistCount || 0} 条`
                + ` · 本子白名单 ${lib.whitelistCount || 0} 个 · 列表 ${items.length} 项`;
            const hint = $('#ads-lib-hint');
            // 兼容极旧 index.html（可能还没有 #ads-lib-grid 容器）：动态补齐，避免整页渲染中断
            let grid = $('#ads-lib-grid');
            if (!grid) {
                grid = document.createElement('div');
                grid.id = 'ads-lib-grid';
                grid.className = 'ads-grid';
                const anchor = $('#ads-lib-summary');
                if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(grid, anchor.nextSibling);
                else grid = null;
            }
            if (hint) hint.textContent = opts.hint || '';
            if (!grid) {
                if (hint) hint.textContent = '⚠ 当前页面的 HTML 是旧版本（缺少图库容器 #ads-lib-grid），请强制刷新（Ctrl+Shift+R）或清除站点数据后重新登录';
                return;
            }

            // 能力探测：后端若是旧版（缺 fetch-previews/rescan），直接给出明确提示而不是让按钮去撞 404
            let caps = null;
            try { caps = await api('/api/ads/capabilities'); } catch (e) { caps = null; }
            const btnRescan = $('#btn-ads-rescan');
            const canFetch = !!(caps && caps.features && (caps.features.fetchPreviews || caps.features.rescan));
            adsLibState.canFetch = canFetch;
            if (btnRescan) {
                btnRescan.disabled = !canFetch;
                btnRescan.title = canFetch
                    ? '按任务记录的广告页码，从 nhentai 重新抓取那几页作为预览图'
                    : '服务端版本过旧（缺少预览回填接口），请重启或重建容器后再试';
            }
            if (!caps) {
                if (hint) hint.textContent = '⚠ 服务端缺少 /api/ads/capabilities（旧版本）：预览回填不可用，请重启或重建容器后刷新页面';
            } else if (!canFetch) {
                if (hint) hint.textContent = `⚠ 服务端 ${caps.version || '旧版本'} 缺少 ads/fetch-previews 接口，预览回填不可用，请更新并重启容器`;
            }

            if (!adsLibState.gidGroups.length) {
                releaseAdsThumbs();
                stopAdsThumbObserver();
                renderAdsLibPager();
                grid.innerHTML = `<div class="muted small" style="line-height:1.9;">
                    还没有收集到广告图（或全部超过保留期，本地图片已自动清理）。<br>
                    · <b>auto</b> 模式：被移除的广告页会自动收录到这里（图片备份在 <code>_ads/</code> 与 <code>data/ads/archive/</code>）<br>
                    · <b>detect</b> 模式：只收录「疑似」页并复制一份预览图，不删除原文件<br>
                    · 也可以到「🧹 广告清理」页上传本地 zip 手动处理
                </div>`;
                return;
            }

            renderAdsLibPage();

            // 自检：数据有、卡片却为 0 → 多数是前端资源版本错配（HTML/CSS 是旧的），给出可执行提示
            if (!grid.children.length && !opts.hint) {
                if (hint) {
                    hint.textContent = `⚠ 图库数据已加载（${items.length} 项），但卡片未渲染：请强制刷新（Ctrl+Shift+R）`
                        + '／清除站点数据后重新登录；若已是最新版本仍为空，请把此提示反馈给开发者';
                }
            }
            // 缩略图由 IntersectionObserver 懒加载（见 observeAdsThumbs）：进入视口前 200px 才逐张请求
        } catch (e) {
            const hint = $('#ads-lib-hint');
            if (hint) {
                hint.textContent = `⚠ 加载广告图库失败：${e.message}`
                    + '（请强制刷新 Ctrl+Shift+R／清除站点数据后重试；仍然失败请把这句提示反馈给开发者）';
            }
            toast('加载广告图库失败：' + esc(e.message), 'err');
        }
    }

    /* ---------- 设置 ---------- */
    const SETTINGS_FIELDS = ['downloadDir', 'requestIntervalMs', 'galleryIntervalMs', 'pageConcurrency',
        'timeoutMs', 'maxAttempts', 'retryDelayMs', 'repairRounds', 'webpQuality',
        'metaUrlTemplate', 'apiUrlTemplate', 'nhApiKey', 'nhCookie', 'userAgent', 'lrrUrl', 'lrrApiKey', 'lrrCategory',
        'lrrUploadIntervalMs', 'adFilterMode', 'adFilterAdBackupDays',
        'oidcIssuer', 'oidcClientId', 'oidcClientSecret', 'oidcScopes', 'oidcRedirectUri', 'sessionTtlDays'];

    async function loadSettings() {
        try {
            const d = await api('/api/settings');
            const s = d.settings;
            state.settings = s;
            for (const f of SETTINGS_FIELDS) {
                const el = $('#set-' + f);
                if (el) el.value = s[f];
            }
            $('#set-convertToWebp').checked = !!s.convertToWebp;
            $('#set-keepOriginal').checked = !!s.keepOriginal;
            $('#set-zipAfterVerify').checked = !!s.zipAfterVerify;
            $('#set-keepFolderAfterZip').checked = !!s.keepFolderAfterZip;
            $('#set-lrrDeleteZipAfterUpload').checked = !!s.lrrDeleteZipAfterUpload;
            $('#set-lrrInheritMeta').checked = s.lrrInheritMeta !== false;
            $('#set-preferCoverHost').checked = !!s.preferCoverHost;
            $('#set-cdnBaseUrls').value = (s.cdnBaseUrls || []).join('\n');
            $('#sharp-status').textContent = d.sharpAvailable
                ? '✓ sharp 已安装：WebP 转换可用（gif → 动态 webp）'
                : '⚠ 未检测到 sharp，转换已自动禁用并保留原格式（npm install sharp 可启用）';
            testCdn();   // 打开设置自动测速各 CDN 节点延迟
        } catch (e) {
            toast('加载设置失败：' + esc(e.message), 'err');
        }
    }

    async function saveSettings() {
        const patch = {};
        for (const f of SETTINGS_FIELDS) {
            const el = $('#set-' + f);
            if (!el) continue;
            // 数字项留空 = 不改（保留服务端当前值），避免误清空变成 0
            if (el.type === 'number' && String(el.value).trim() === '') continue;
            patch[f] = el.type === 'number' ? Number(el.value) : el.value;
        }
        patch.convertToWebp = $('#set-convertToWebp').checked;
        patch.keepOriginal = $('#set-keepOriginal').checked;
        patch.zipAfterVerify = $('#set-zipAfterVerify').checked;
        patch.keepFolderAfterZip = $('#set-keepFolderAfterZip').checked;
        patch.lrrDeleteZipAfterUpload = $('#set-lrrDeleteZipAfterUpload').checked;
        patch.lrrInheritMeta = $('#set-lrrInheritMeta').checked;
        patch.preferCoverHost = $('#set-preferCoverHost').checked;
        patch.cdnBaseUrls = $('#set-cdnBaseUrls').value.split('\n').map(v => v.trim()).filter(Boolean);

        // 防呆：浏览器自动填充 / 手误常把 API Key 填进「v2 API 模板」框，
        // 会让服务端 fetch('nhk_xxx') 直接解析失败、导致元数据补取全挂 —— 这里自动搬回正确字段。
        const tplVal = String(patch.apiUrlTemplate || '').trim();
        if (tplVal && !/^https?:\/\//i.test(tplVal)) {
            let moved = false;
            if (/^nhk[_-]?[A-Za-z0-9_-]{8,}$/.test(tplVal) && !String(patch.nhApiKey || '').trim()) {
                patch.nhApiKey = tplVal;
                const keyEl = $('#set-nhApiKey');
                if (keyEl) keyEl.value = tplVal;
                moved = true;
            }
            patch.apiUrlTemplate = '';
            const tplEl = $('#set-apiUrlTemplate');
            if (tplEl) tplEl.value = '';
            toast(moved
                ? '检测到 API Key 被填进了「v2 API 模板」框，已自动移到「nhentai API Key」'
                : '「v2 API 模板」必须是 http(s):// 开头的地址，已清空（将使用官方 v2 API）', 'err');
        }
        try {
            await api('/api/settings', { method: 'PUT', body: { settings: patch } });
            $('#settings-msg').textContent = '✓ 已保存 ' + new Date().toLocaleTimeString();
            toast('设置已保存', 'ok');
        } catch (e) {
            toast('保存失败：' + esc(e.message), 'err');
        }
    }

    /* ---------- API 密钥 ---------- */
    async function loadKeys() {
        try {
            const d = await api('/api/keys');
            const tbody = $('#key-table tbody');
            tbody.innerHTML = (d.keys || []).map(k => `
                <tr>
                    <td>${esc(k.name)}</td>
                    <td><code>${esc(k.prefix)}…</code></td>
                    <td>${esc(fmtLocalTime(k.createdAt))}</td>
                    <td>${k.lastUsedAt ? esc(fmtLocalTime(k.lastUsedAt)) : '从未使用'}</td>
                    <td style="text-align:right"><button class="btn small danger" data-key-revoke="${k.id}">吊销</button></td>
                </tr>`).join('') || '<tr><td colspan="5" class="muted">暂无密钥</td></tr>';
        } catch (e) {
            toast('加载密钥失败：' + esc(e.message), 'err');
        }
    }

    async function createKey() {
        const name = $('#key-name').value.trim() || '新密钥';
        try {
            const d = await api('/api/keys', { method: 'POST', body: { name } });
            $('#key-new').classList.remove('hidden');
            $('#key-new-value').textContent = d.rawKey;
            $('#key-name').value = '';
            toast('密钥已生成，请立即复制', 'ok');
            loadKeys();
        } catch (e) {
            toast('生成失败：' + esc(e.message), 'err');
        }
    }

    /* ---------- 日志 ---------- */
    async function loadLogs() {
        try {
            const d = await api('/api/logs?since=' + state.logSeq);
            if (d.logs && d.logs.length) {
                const box = $('#log-list');
                for (const l of d.logs) {
                    const line = document.createElement('div');
                    line.className = 'log-line';
                    line.innerHTML = `<span class="log-ts">${esc((fmtLocalTime(l.ts).split(' ').pop()) || l.ts.slice(11, 19))}</span>` +
                        `<span class="log-level ${esc(l.level)}">${esc(l.level.toUpperCase())}</span>` +
                        `<span class="log-msg">${esc(l.msg)}</span>`;
                    box.appendChild(line);
                }
                state.logSeq = d.latest;
                if (box.children.length > 800) box.innerHTML = '';
                if ($('#log-follow').checked) box.scrollTop = box.scrollHeight;
            }
        } catch (e) { /* 日志轮询失败静默 */ }
    }

    /* ---------- 历史下载记录 ---------- */
    async function loadHistory() {
        try {
            const d = await api('/api/history');
            state.history = (d.gids || []).map(String);
            renderHistory();
        } catch (e) {
            toast('加载历史记录失败：' + esc(e.message), 'err');
        }
    }

    function renderHistory() {
        const all = (state.history || []).map(String);
        const q = ($('#history-search').value || '').trim();
        const rows = all.filter(g => !q || g.includes(q));
        $('#history-summary').textContent = `共 ${all.length} 条历史记录${q ? `，搜索命中 ${rows.length} 条` : ''}`;
        const box = $('#history-list');
        if (!rows.length) {
            box.innerHTML = '<div class="muted">暂无记录</div>';
            return;
        }
        const shown = rows.slice(0, 500);
        box.innerHTML = shown.map(g =>
            `<a href="https://nhentai.net/g/${esc(g)}/" target="_blank" title="在 nHentai 打开 ${esc(g)}">${esc(g)}</a>`
        ).join('') + (rows.length > 500 ? '<div class="muted small">… 仅显示前 500 条，请用搜索过滤</div>' : '');
    }

    async function exportHistory() {
        try {
            const res = await fetch(API_BASE + 'api/history/export', { headers: { 'X-API-Key': state.apiKey } });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const blob = await res.blob();
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `nh_downloaded_history_${fmtLocalTime(new Date()).slice(0, 10).replace(/[\/\s]/g, '')}.json`;
            a.click();
            URL.revokeObjectURL(a.href);
            toast('历史记录已备份到本地（与前端备份同格式）', 'ok');
        } catch (e) {
            toast('备份失败：' + esc(e.message), 'err');
        }
    }

    async function importHistory(file) {
        try {
            const text = await file.text();
            const data = JSON.parse(text);
            const gids = Array.isArray(data) ? data : (Array.isArray(data.gids) ? data.gids : null);
            if (!gids) throw new Error('文件格式不正确（需要 ["gid",...] 数组）');
            const d = await api('/api/history/import', { method: 'POST', body: { gids } });
            toast(`导入成功：新增 ${d.added} 条，当前共 ${d.total} 条`, 'ok');
            loadHistory();
        } catch (e) {
            toast('导入失败：' + esc(e.message), 'err');
        }
    }

    /* ---------- CDN 节点测速 ---------- */
    async function testCdn() {
        const status = $('#cdn-test-status');
        const urls = $('#set-cdnBaseUrls').value.split('\n').map(v => v.trim()).filter(Boolean);
        if (!urls.length) {
            $('#cdn-latency-table tbody').innerHTML = '';
            status.textContent = '未配置 CDN 节点';
            return;
        }
        status.textContent = '📡 测速中…';
        try {
            const d = await api('/api/cdn/test', { method: 'POST', body: { urls } });
            const rows = d.results || [];
            rows.sort((a, b) => (a.latencyMs == null ? 1e9 : a.latencyMs) - (b.latencyMs == null ? 1e9 : b.latencyMs));
            $('#cdn-latency-table tbody').innerHTML = rows.map(r => {
                const lat = r.ok ? r.latencyMs : null;
                const cls = lat == null ? 'lat-bad' : (lat < 200 ? 'lat-good' : (lat < 500 ? 'lat-mid' : 'lat-bad'));
                return `<tr>
                    <td><code>${esc(r.url)}</code></td>
                    <td class="${cls}"><b>${lat == null ? '—' : lat + ' ms'}</b></td>
                    <td class="${r.ok ? 'lat-good' : 'lat-bad'}">${r.ok ? '正常' : esc(r.error || '失败')}</td>
                </tr>`;
            }).join('');
            status.textContent = `测速完成（快→慢排序）· ${new Date().toLocaleTimeString()}`;
        } catch (e) {
            status.textContent = '测速失败：' + esc(e.message);
        }
    }

    /* ---------- 事件绑定与启动 ---------- */
    function bind() {
        $('#gate-submit').addEventListener('click', loginWithPassword);
        $('#gate-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') loginWithPassword(); });
        $('#gate-sso').addEventListener('click', () => { window.location.href = API_BASE + 'auth/oidc/login'; });

        $('#btn-logout').addEventListener('click', async () => {
            try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) { /* 忽略 */ }
            localStorage.removeItem('nhServerKey');
            state.apiKey = '';
            $('#gate-user').value = '';
            $('#gate-pass').value = '';
            $('#gate-error').textContent = '';
            await initGate(false);   // 主动退出：显示登录门与 SSO 按钮但不自动跳转（否则静默 SSO 会立刻登回）
            showGate();
        });

        $('#btn-change-pw').addEventListener('click', async () => {
            const st = $('#pw-status');
            const currentPassword = $('#pw-current').value;
            const newPassword = $('#pw-new').value;
            if (!currentPassword || !newPassword) { st.textContent = '✗ 请填写当前密码与新密码'; return; }
            st.textContent = '🔐 提交中…';
            try {
                await api('/api/auth/password', { method: 'POST', body: { currentPassword, newPassword } });
                st.textContent = '✓ 密码已修改';
                $('#pw-current').value = '';
                $('#pw-new').value = '';
            } catch (e) {
                st.textContent = '✗ ' + esc(e.message);
            }
        });

        $$('.nav-item').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));

        $('#task-filters').addEventListener('click', (e) => {
            const btn = e.target.closest('.chip-btn');
            if (!btn) return;
            state.filter = btn.dataset.filter;
            state.page = 1;
            $$('#task-filters .chip-btn').forEach(b => b.classList.toggle('active', b === btn));
            renderTasks();
        });

        $('#task-pager').addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-page]');
            if (!btn || btn.disabled) return;
            state.page += btn.dataset.page === 'next' ? 1 : -1;
            renderTasks();
        });

        $('#btn-clear-done').addEventListener('click', async () => {
            const done = (state.counts && state.counts.completed) || 0;
            if (!done) { toast('没有已下载的任务记录'); return; }
            const ok = await showConfirm({
                title: '清空已下载',
                icon: '🗑️',
                okText: '清空',
                message: `确定清空 <b>${done}</b> 条已下载任务记录？<br><span class="muted small">磁盘上的 zip / 文件不会被删除</span>`
            });
            if (!ok) return;
            try {
                const d = await api('/api/queue/clear-completed', { method: 'POST' });
                toast(`已清空 ${d.removed} 条已下载记录`, 'ok');
                refreshAll();
            } catch (e) { toast('操作失败：' + esc(e.message), 'err'); }
        });

        $('#task-list').addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-act]');
            if (!btn) return;
            if (btn.dataset.act === 'open') {
                const gid = String(btn.dataset.gid || '').replace(/\D/g, '');
                if (gid) window.open(`https://nhentai.net/g/${gid}/`, '_blank', 'noopener');
                return;
            }
            taskAction(btn.dataset.act, btn.dataset.id);
        });

        // 广告清理（本地 zip 上传 → 预览 → 下载）
        $('#btn-ads-upload').addEventListener('click', async () => {
            const input = $('#ads-file');
            const file = input.files && input.files[0];
            if (!file) { toast('请先选择 zip 文件', 'err'); return; }
            const btn = $('#btn-ads-upload');
            const st = $('#ads-job-status');
            btn.disabled = true;
            st.textContent = `正在上传并识别：${file.name}（${formatBytes(file.size)}）…`;
            try {
                const d = await apiUploadZip(file);
                st.textContent = `✓ 已识别：${d.job.pages} 页，疑似广告 ${(d.job.candidate || []).length} 页`;
                openAdsJob(d.job.id);
                loadAdsJobs();
            } catch (e) {
                st.textContent = '';
                toast('上传失败：' + esc(e.message), 'err');
            } finally {
                btn.disabled = false;
            }
        });
        $('#btn-ads-jobs-refresh').addEventListener('click', loadAdsJobs);
        $('#btn-ads-lib-refresh').addEventListener('click', () => loadAdsLibrary());

        // 广告图库：手动清空记录（清列表；指纹不清空，仍参与识别判定）
        const btnAdsClear = $('#btn-ads-clear');
        if (btnAdsClear) {
            btnAdsClear.addEventListener('click', async () => {
                const ok = await showConfirm({
                    title: '清空广告图库记录', icon: '🧹', okText: '清空记录',
                    message: '清空广告图库的<b>命中记录</b>（列表会变空）。<br><span class="muted small">指纹本身<b>不会清空</b>（仍参与后续广告识别判定 / 屏蔽名单）；本地已备份的预览图按保留期自动回收。</span>'
                });
                if (!ok) return;
                try {
                    const r = await api('/api/ads/library/clear', { method: 'POST' });
                    toast(`已清空记录（${r.cleared || 0} 个指纹的命中记录）`, 'ok');
                    loadAdsLibrary();
                } catch (err) { toast('清空失败：' + esc(err.message), 'err'); }
            });
        }

        // 广告图库分页：委托到 section（兼容旧版 HTML 里还没有 #ads-lib-pager 容器的情况）
        const adsLibSection = $('#view-ads-library');
        if (adsLibSection) {
            adsLibSection.addEventListener('click', (e) => {
                const btn = e.target.closest('#ads-lib-pager button[data-page]');
                if (!btn || btn.disabled) return;
                const totalPages = Math.max(1, Math.ceil(adsLibState.gidGroups.length / adsLibState.pageSize));
                let p = adsLibState.page;
                if (btn.dataset.page === 'prev') p--;
                else if (btn.dataset.page === 'next') p++;
                else p = parseInt(btn.dataset.page, 10) || 1;
                adsLibState.page = Math.min(Math.max(1, p), totalPages);
                renderAdsLibPage();
            });
        }

        // 测试 nhentai API Key（v2 /api/v2/user 需认证：有效=200，无效=401）
        const nhTestBtn = $('#btn-nh-test');
        if (nhTestBtn) {
            nhTestBtn.addEventListener('click', async () => {
                const btn = nhTestBtn;
                const st = $('#nh-test-status');
                const input = $('#set-nhApiKey');
                btn.disabled = true;
                if (st) st.textContent = '校验中…';
                try {
                    const r = await api('/api/nh/test', {
                        method: 'POST',
                        body: { apiKey: input ? String(input.value).trim() : '' }
                    });
                    const user = r.user && r.user.username ? `（用户 ${r.user.username}）` : '';
                    if (st) st.textContent = r.ok ? `✓ 有效${user} → 45 次/分钟` : `✗ ${r.error || '无效'}`;
                    toast(r.ok ? 'nhentai API Key 有效（45 次/分钟）' : 'Key 校验失败：' + (r.error || ''), r.ok ? 'ok' : 'err');
                } catch (e) {
                    if (st) st.textContent = '✗ ' + e.message;
                    toast('校验失败：' + esc(e.message), 'err');
                } finally {
                    btn.disabled = false;
                }
            });
        }

        // 广告图库：从已下载的 zip 重新提取广告页，补齐历史缺失的预览图/指纹
        $('#btn-ads-rescan').addEventListener('click', async () => {
            const btn = $('#btn-ads-rescan');
            const hint = $('#ads-lib-hint');
            btn.disabled = true;
            try {
                const d = await api('/api/ads/library');
                // 过去只取前 20 个 gid，导致「点了补全没反应」；这里全量串行处理并实时反馈进度
                const gids = [...new Set((d.items || []).flatMap(it => it.gids || []))].slice(0, 200);
                if (!gids.length) { toast('没有需要补全的本子', 'err'); return; }
                let ok = 0;
                let failed = 0;
                let collected = 0;
                const reasons = [];
                for (let i = 0; i < gids.length; i++) {
                    const gid = gids[i];
                    if (hint) hint.textContent = `正在补全广告预览… ${i + 1}/${gids.length}（gid ${gid}）`;
                    let got = 0;
                    let reason = '';
                    // ① 首选：按任务记录的广告页码直接从 nhentai 重抓（zip 里没有广告页）
                    try {
                        const r = await api('/api/ads/fetch-previews', { method: 'POST', body: { gid } });
                        got += r.fetched || 0;
                        if (!got && Array.isArray(r.reasons) && r.reasons.length) reason = r.reasons[0];
                    } catch (err) {
                        reason = err.message;
                    }
                    // ② 回退：从已下载 zip 重扫（探测型任务/未删广告时有效）
                    if (!got) {
                        try {
                            const r2 = await api('/api/ads/rescan', { method: 'POST', body: { gid } });
                            got += r2.collected || 0;
                        } catch (err2) { /* 无法恢复 */ }
                    }
                    collected += got;
                    if (got) ok++;
                    else {
                        failed++;
                        if (reason) reasons.push(`${gid}: ${reason}`);
                    }
                }
                const tail = reasons.length ? `；失败示例 → ${reasons.slice(0, 2).join(' ｜ ')}` : '';
                const doneMsg = `✓ 补全完成：${ok} 本成功 / ${failed} 本失败，新增 ${collected} 条预览${tail}`;
                toast(`补全完成：新增 ${collected} 条预览（${failed} 本无图）`, collected ? 'ok' : 'err');
                loadAdsLibrary({ hint: doneMsg });
            } catch (e) {
                toast('补全失败：' + esc(e.message), 'err');
            } finally {
                btn.disabled = false;
            }
        });

        $('#ads-job-list').addEventListener('click', async (e) => {
            const btn = e.target.closest('button[data-ads]');
            if (!btn) return;
            const id = btn.dataset.id;
            if (btn.dataset.ads === 'open') { openAdsJob(id); return; }
            if (btn.dataset.ads === 'download') {
                try {
                    await downloadAuthed(
                        `api/ads/jobs/${id}/download?which=out`,
                        String(btn.dataset.name || 'book').replace(/\.zip$/i, '') + '_clean.zip'
                    );
                } catch (err) { toast('下载失败：' + esc(err.message), 'err'); }
                return;
            }
            if (btn.dataset.ads === 'delete') {
                const ok = await showConfirm({
                    title: '删除清理任务', icon: '🗑️', okText: '删除',
                    message: '删除该任务及其服务器缓存？<br><span class="muted small">已下载到本地的干净包不受影响</span>'
                });
                if (!ok) return;
                try {
                    await api('/api/ads/jobs/' + id, { method: 'DELETE' });
                    toast('已删除', 'ok');
                    loadAdsJobs();
                } catch (err) { toast('删除失败：' + esc(err.message), 'err'); }
            }
        });

        // 广告图库（gid 聚合卡片）：滑动槽箭头 + 勾选后出现「误判广告 重新下载」
        $('#ads-lib-grid').addEventListener('click', async (e) => {
            // ① 滑动槽左右箭头：单击滚动约 3 张
            const arrow = e.target.closest('.gid-scroll');
            if (arrow) {
                const wrap = arrow.closest('.gid-thumbs-wrap');
                const box = wrap && wrap.querySelector('.gid-thumbs');
                if (box) {
                    const dx = (88 + 6) * 3 * (arrow.classList.contains('left') ? -1 : 1);
                    box.scrollBy({ left: dx, behavior: 'smooth' });
                    setTimeout(syncGidScrollArrows, 350);
                }
                return;
            }
            // ② 点击缩略图 → 放大查看（点勾选框区域不触发）
            const thumbEl = e.target.closest('.gid-thumb');
            if (thumbEl && !e.target.closest('.ads-pick')) {
                openAdZoom(thumbEl.querySelector('img.ads-thumb'));
                return;
            }
            // ③ 全选 / 取消全选：切换当前本子全部缩略图的勾选（再点一下 → 取消全选）
            const pickAllBtn = e.target.closest('button[data-pickall-gid]');
            if (pickAllBtn) {
                const card = pickAllBtn.closest('.gid-card');
                const boxes = card ? Array.from(card.querySelectorAll('.ads-pick input')) : [];
                if (!boxes.length) return;
                const allChecked = boxes.every(b => b.checked);
                boxes.forEach(b => { b.checked = !allChecked; });
                card.classList.toggle('has-pick', !allChecked);   // 全选后「误判广告 重新下载」按钮随之显示
                pickAllBtn.textContent = allChecked ? '全选' : '取消全选';
                return;
            }
            // ④ 误判广告 → 屏蔽勾选的指纹 + 重新下载该本子（新上传成功后删 LRR 旧版）
            const redlBtn = e.target.closest('button[data-redl-gid]');
            if (!redlBtn) return;
            const card = redlBtn.closest('.gid-card');
            const gid = redlBtn.dataset.redlGid;
            const picked = card ? Array.from(card.querySelectorAll('.ads-pick input:checked')).map(x => x.dataset.sha1) : [];
            if (!picked.length) { toast('请先勾选要屏蔽的误判指纹', 'err'); return; }
            const ok = await showConfirm({
                title: '误判广告：重新下载', icon: '♻️', okText: '重新下载',
                message: `将<b>屏蔽本子 ${esc(gid)} 中勾选的 ${picked.length} 张指纹</b>（今后不再自动删除），并<b>重新下载本子 ${esc(gid)}</b>、重新上传 LANraragi（上传成功后自动删除远端同 gid 的旧版本）。<br><span class="muted small">未勾选的指纹保持不变；耗时取决于页数，可在「下载队列」查看进度</span>`
            });
            if (!ok) return;
            const oldTxt = redlBtn.textContent;
            redlBtn.disabled = true;
            redlBtn.textContent = '处理中…';
            try {
                const r = await api('/api/ads/library/redownload', { method: 'POST', body: { gid, sha1s: picked } });
                toast(`已屏蔽 ${r.blocked ? r.blocked.length : picked.length} 张指纹，重新入队本子 ${gid}`, 'ok');
                loadAdsLibrary();
            } catch (err) {
                toast('操作失败：' + esc(err.message), 'err');
                redlBtn.disabled = false;
                redlBtn.textContent = oldTxt;
            }
        });

        // 广告图库：勾选指纹 → 该卡片显示「误判广告 重新下载」（全取消 → 隐藏）；滑动槽滚动 → 刷新箭头
        {
            const adsLibGridEl = $('#ads-lib-grid');
            if (adsLibGridEl) {
                adsLibGridEl.addEventListener('change', (e) => {
                    const cb = e.target.closest('.ads-pick input[type=checkbox]');
                    if (!cb) return;
                    const card = cb.closest('.gid-card');
                    if (!card) return;
                    const boxes = Array.from(card.querySelectorAll('.ads-pick input'));
                    const picked = boxes.filter(b => b.checked).length;
                    card.classList.toggle('has-pick', picked > 0);
                    // 全选按钮文案随勾选状态同步（全部勾上 → 显示「取消全选」）
                    const pa = card.querySelector('button[data-pickall-gid]');
                    if (pa) pa.textContent = (picked > 0 && picked === boxes.length) ? '取消全选' : '全选';
                });
                // scroll 事件不冒泡：用捕获阶段监听滑动槽滚动
                adsLibGridEl.addEventListener('scroll', () => syncGidScrollArrows(), true);
            }
        }

        $('#btn-pause').addEventListener('click', async () => {
            try {
                await api('/api/queue/' + (state.paused ? 'resume' : 'pause'), { method: 'POST' });
                toast(state.paused ? '队列已继续' : '队列已暂停', 'ok');
                refreshAll();
            } catch (e) { toast('操作失败：' + esc(e.message), 'err'); }
        });

        $('#btn-retry-failed').addEventListener('click', async () => {
            try {
                const d = await api('/api/queue/retry-failed', { method: 'POST' });
                toast(`已重新排队 ${d.count} 个失败任务`, 'ok');
                refreshAll();
            } catch (e) { toast('操作失败：' + esc(e.message), 'err'); }
        });

        $('#btn-save-settings').addEventListener('click', saveSettings);
        $('#btn-cdn-test').addEventListener('click', testCdn);
        $('#btn-lrr-test').addEventListener('click', async () => {
            const st = $('#lrr-test-status');
            st.textContent = '🔌 测试中…';
            try {
                const d = await api('/api/lrr/test', {
                    method: 'POST',
                    body: {
                        lrrUrl: $('#set-lrrUrl').value.trim(),
                        lrrApiKey: $('#set-lrrApiKey').value.trim(),
                        lrrCategory: $('#set-lrrCategory').value.trim()
                    }
                });
                st.textContent = d.ok ? `✓ 连接成功（LANraragi 现有 ${d.count} 个本子）` : `✗ ${esc(d.error || '连接失败')}`;
            } catch (e) {
                st.textContent = '✗ ' + esc(e.message);
            }
        });
        $('#btn-create-key').addEventListener('click', createKey);

        // 历史下载记录
        $('#history-search').addEventListener('input', renderHistory);
        $('#btn-history-export').addEventListener('click', exportHistory);
        $('#btn-history-import').addEventListener('click', () => $('#history-import-input').click());
        $('#history-import-input').addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (file) importHistory(file);
            e.target.value = '';
        });
        $('#btn-copy-new-key').addEventListener('click', () => {
            navigator.clipboard.writeText($('#key-new-value').textContent)
                .then(() => toast('已复制到剪贴板', 'ok'))
                .catch(() => toast('复制失败，请手动选择复制', 'err'));
        });

        $('#key-table').addEventListener('click', async (e) => {
            const btn = e.target.closest('button[data-key-revoke]');
            if (!btn) return;
            const ok = await showConfirm({
                title: '吊销 API 密钥',
                icon: '🔑',
                okText: '吊销',
                message: '确定吊销此密钥？<br><span class="muted small">使用该密钥的客户端将立即失去访问权限</span>'
            });
            if (!ok) return;
            try {
                await api('/api/keys/' + btn.dataset.keyRevoke, { method: 'DELETE' });
                toast('密钥已吊销', 'ok');
                loadKeys();
            } catch (err) { toast('吊销失败：' + esc(err.message), 'err'); }
        });

        setInterval(refreshAll, 2000);
    }

    bind();
    (async () => {
        try {
            const me = await api('/api/auth/me');
            if (me && (me.user || me.keyName)) { await enterApp(); return; }
        } catch (e) { /* 未登录 */ }
        // 未登录才进登录门（OIDC 启用时自动跳转 SSO；已登录用户不会被带去 IdP）
        await initGate();
        showGate();
    })();
})();
