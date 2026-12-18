window.__ModuleLoader__.load({
  id: '@local/dsh-memzone',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: '10px', padding: '16px 20px', boxSizing: 'border-box', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', overflow: 'auto' },
      bar: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      tab: (on) => ({
        padding: '5px 12px', borderRadius: '6px', cursor: 'pointer', fontSize: '13px',
        border: '1px solid ' + (on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'),
        background: on ? 'var(--dsw-alias-brand-primary)' : 'transparent',
        color: on ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-secondary)',
      }),
      btn: { padding: '5px 12px', borderRadius: '6px', cursor: 'pointer', fontSize: '12px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)' },
      card: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1)', padding: '12px 14px' },
      kv: { display: 'grid', gridTemplateColumns: '130px 1fr', gap: '6px 12px', fontSize: '12.5px' },
      k: { color: 'var(--dsw-alias-label-secondary)' },
      v: { wordBreak: 'break-all', fontVariantNumeric: 'tabular-nums' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '11.5px' },
      th: { textAlign: 'left', padding: '5px 8px', color: 'var(--dsw-alias-label-secondary)', fontWeight: 500, borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: '12px', whiteSpace: 'nowrap' },
      td: { padding: '5px 8px', borderBottom: '1px solid var(--dsw-alias-border-l1)', verticalAlign: 'top', fontSize: '12px' },
      hint: { color: 'var(--dsw-alias-label-secondary)', fontSize: '11.5px' },
      ok: { color: 'var(--dsw-alias-state-success-primary)' },
      bad: { color: 'var(--dsw-alias-state-error-primary)' },
    };

    const fmtBytes = (n) => {
      if (!n) return '0 B';
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
      return (n / 1048576).toFixed(2) + ' MB';
    };
    const fmtTime = (ms) => {
      const d = new Date(ms);
      const p = (x) => String(x).padStart(2, '0');
      return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    };

    const openFolder = (dir) => {
      fetch('/memzone/open?dir=' + encodeURIComponent(dir)).catch(() => {});
    };

    function Row(props) {
      return h('div', { style: { ...S.k } }, props.label);
    }

    function KV(props) {
      return h('div', { style: S.kv },
        h('div', { style: S.k }, props.label),
        h('div', { style: { ...S.v, ...(props.mono ? S.mono : {}) } }, props.value),
      );
    }

    function SessionPanel(props) {
      const s = props.data && props.data.session;
      const rules = props.data && props.data.rules;
      if (!s) {
        return h('div', { style: S.hint },
          '这个会话还没有记忆区。说一轮话就会在工作区根下的 .dsh-memzone/ 里建好——' +
          '如果说完一轮还是没有，看日志里有没有 skip: no cwd 或 zone mkdir failed。');
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { style: S.card },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' } },
            h('div', { style: { fontWeight: 600 } }, '记忆文件'),
            props.data.zoneDir ? h('button', { style: S.btn, onClick: () => openFolder(props.data.zoneDir) }, '打开所在文件夹') : null,
          ),
          h('div', { style: S.kv },
            h('div', { style: S.k }, '路径'), h('div', { style: { ...S.v, ...S.mono } }, s.path || '—'),
            h('div', { style: S.k }, '大小'), h('div', { style: S.v }, fmtBytes(s.bytes) + ' · ' + (s.chars || 0).toLocaleString() + ' 字符'),
            h('div', { style: S.k }, '块数 / 末轮'), h('div', { style: S.v }, (s.blocks || 0) + ' 块 · ' + (s.lastBlock ? 'T' + s.lastBlock : '—') + (s.lastDate ? ' · ' + s.lastDate : '')),
            h('div', { style: S.k }, 'INDEX 段'), h('div', { style: S.v }, (s.indexChars || 0).toLocaleString() + ' 字符'),
            h('div', { style: S.k }, '守则 _rules.md'), h('div', { style: S.v }, rules ? fmtBytes(rules.bytes) + ' · 每轮注入 ' + rules.chars + ' 字符' : '全局守则不存在（不注入）'),
          ),
        ),
        h('div', { style: S.card },
          h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, '插件调用日志'),
          h('div', { style: { ...S.hint, marginBottom: '8px' } }, '模型每次调用 mem_search / mem_read 的记录，只保留最近 300 条。'),
          props.data.log && props.data.log.length
            ? h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
                h('thead', null, h('tr', null,
                  ['时间', '轮次', '工具', '参数', '结果', '耗时'].map((t) => h('th', { key: t, style: S.th }, t)),
                )),
                h('tbody', null, props.data.log.slice().reverse().map((e, i) =>
                  h('tr', { key: i },
                    h('td', { style: { ...S.td, ...S.mono } }, fmtTime(e.t)),
                    h('td', { style: S.td }, e.turn ? 'T' + e.turn : '—'),
                    h('td', { style: S.td }, e.tool),
                    h('td', { style: { ...S.td, ...S.mono, maxWidth: '220px' } },
                      e.tool === 'mem_search' ? e.query : (e.turns || []).join(',')),
                    h('td', { style: S.td },
                      e.tool === 'mem_search'
                        ? (e.hits ? h('span', { style: S.ok }, '命中 ' + e.hits + '/' + e.total + (e.top ? ' · ' + e.top : '')) : h('span', { style: S.hint }, '无命中'))
                        : (e.found || 0) + ' 块 / ' + (e.chars || 0) + ' 字符'),
                    h('td', { style: { ...S.td, ...S.mono } }, (e.ms || 0) + 'ms'),
                  ),
                )),
              )
            : h('div', { style: S.hint }, '还没有调用记录。'),
        ),
      );
    }

    function ZonePanel(props) {
      const list = (props.data && props.data.sessions) || [];
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { style: S.card },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' } },
            h('div', { style: { fontWeight: 600 } }, '工作区记忆目录'),
            props.data && props.data.zoneDir ? h('button', { style: S.btn, onClick: () => openFolder(props.data.zoneDir) }, '打开文件夹') : null,
          ),
          h('div', { style: { ...S.v, ...S.mono } }, (props.data && props.data.zoneDir) || '—'),
          h('div', { style: { ...S.hint, marginTop: '8px' } }, '一个工作区一个目录，一个会话一个文件。跨工作区不可访问。'),
        ),
        h('div', { style: S.card },
          h('div', { style: { fontWeight: 600, marginBottom: '8px' } }, '全部会话 (' + list.length + ')'),
          list.length
            ? h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
                h('thead', null, h('tr', null,
                  ['会话', '块数', '大小', '末轮', '状态'].map((t) => h('th', { key: t, style: S.th }, t)),
                )),
                h('tbody', null, list.map((s) =>
                  h('tr', { key: s.id },
                    h('td', { style: { ...S.td, ...S.mono } },
                      s.shortId + (props.selfId && s.id === props.selfId ? ' ←本会话' : '')),
                    h('td', { style: S.td }, s.blocks || 0),
                    h('td', { style: S.td }, fmtBytes(s.bytes)),
                    h('td', { style: S.td }, s.lastBlock ? 'T' + s.lastBlock + (s.lastDate ? ' · ' + s.lastDate : '') : '—'),
                    h('td', { style: S.td }, s.exists ? h('span', { style: S.ok }, '正常') : h('span', { style: S.bad }, '缺失')),
                  ),
                )),
              )
            : h('div', { style: S.hint }, '本工作区暂无其它会话。'),
        ),
      );
    }

    const KIND_LABEL = {
      search: '检索',
      'record:new': '新建',
      'record:resolve': '补解',
      'record:dedup': '去重',
      list: '列表',
      'auto-block': '自动落块',
      'auto-tried': '补轨迹',
    };

    const errKind = (e) => (e.kind === 'record' ? 'record:' + e.result : e.kind);

    function ErrorPanel(props) {
      const d = props.data && props.data.errors;
      const [openN, setOpenN] = React.useState(0);
      if (!d) {
        return h('div', { style: S.card }, h('div', { style: S.hint }, '错误记忆数据读取失败（Host 侧日志里有原因）。'));
      }

      const head = h('div', { style: S.card },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' } },
          h('div', { style: { fontWeight: 600 } }, '全局错误记忆'),
          d.dir ? h('button', { style: S.btn, onClick: () => openFolder(d.dir) }, '打开文件夹') : null,
        ),
        h('div', { style: S.kv },
          h('div', { style: S.k }, '路径'), h('div', { style: { ...S.v, ...S.mono } }, d.path || '—'),
          h('div', { style: S.k }, '规模'), h('div', { style: S.v }, fmtBytes(d.bytes) + ' · ' + (d.chars || 0).toLocaleString() + ' 字符'),
          h('div', { style: S.k }, '块 / 报错'), h('div', { style: S.v }, (d.blocks || 0) + ' 块 · ' + (d.errs || 0) + ' 条'),
          h('div', { style: S.k }, '已解决 / 未解决'),
          h('div', { style: S.v }, h('span', { style: S.ok }, String(d.solved || 0)), ' / ', h('span', { style: S.hint }, String(d.open || 0))),
        ),
        h('div', { style: { ...S.hint, marginTop: '8px' } },
          '跨会话共用，不分工作区。命中后只返回解决方式（@@FIX@@），同一报错已有解决方式时不再重复写入。'),
      );

      if (!d.exists) {
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } }, head,
          h('div', { style: S.card }, h('div', { style: S.hint }, '还没踩过坑，文件还不存在——第一次报错时自动创建。')));
      }

      const blocks = (d.list || []).map((b) => {
        const on = openN === b.n;
        const solvedAll = b.errs.length > 0 && b.errs.every((e) => e.fix);
        return h('div', { key: 'b' + b.n, style: { ...S.card, padding: '10px 12px' } },
          h('div', {
            style: { display: 'flex', gap: '8px', alignItems: 'baseline', cursor: 'pointer' },
            onClick: () => setOpenN(on ? 0 : b.n),
          },
            h('span', { style: { ...S.mono, fontWeight: 600 } }, 'E' + b.n),
            h('span', { style: solvedAll ? S.ok : S.hint }, solvedAll ? '已解决' : '未解决'),
            h('span', { style: { ...S.mono, ...S.hint } }, b.date || ''),
            h('span', { style: { flex: 1 } }),
            h('span', { style: S.hint }, on ? '收起' : (b.errs.length || 0) + ' 条 ›'),
          ),
          h('div', { style: { ...S.mono, fontSize: '11.5px', marginTop: '6px', color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' } },
            b.errs[0] ? b.errs[0].sig : ''),
          on
            ? h('div', { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '8px' } },
                b.ctx ? h('div', { style: { ...S.mono, ...S.hint, wordBreak: 'break-all' } }, '@@CTX@@ ' + b.ctx) : null,
                b.steps ? h('div', { style: { ...S.mono, ...S.hint, wordBreak: 'break-all' } }, '@@STEPS@@ ' + b.steps) : null,
                b.errs.map((e, i) => h('div', {
                  key: 'e' + b.n + '-' + i,
                  style: { borderLeft: '2px solid var(--dsw-alias-border-l2)', paddingLeft: '8px', display: 'flex', flexDirection: 'column', gap: '4px' },
                },
                  h('div', { style: { ...S.mono, wordBreak: 'break-all' } }, '@@ERR@@ ' + e.sig),
                  e.fix
                    ? h('div', { style: { ...S.mono, color: 'var(--dsw-alias-state-success-primary)', wordBreak: 'break-all' } }, '@@FIX@@ ' + e.fix)
                    : h('div', { style: { ...S.mono, ...S.hint } }, '（还没有解决方式）'),
                  e.tried ? h('div', { style: { ...S.mono, ...S.hint, wordBreak: 'break-all' } }, '@@TRIED@@ ' + e.tried) : null,
                  e.raw ? h('div', { style: { ...S.mono, ...S.hint, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, '@@RAW@@ ' + e.raw) : null,
                  e.use ? h('div', { style: S.hint }, '命中复用 ' + e.use + ' 次') : null,
                )),
              )
            : null,
        );
      });

      const logRows = (d.log || []).map((e, i) => {
        const k = errKind(e);
        let detail = '';
        if (e.kind === 'search') {
          detail = (e.hits ? '命中 ' + e.hits + (e.top ? ' · ' + e.top : '') + ' score=' + e.score : '无命中') + (e.query ? ' · ' + e.query : '');
        } else if (e.kind === 'record') {
          detail = 'E' + e.n + (e.sig ? ' · ' + e.sig : '');
        } else if (e.kind === 'auto-block') {
          detail = 'E' + e.n + ' · ' + e.errs + ' 条';
        } else if (e.kind === 'auto-tried') {
          detail = 'E' + e.n + (e.sig ? ' · ' + e.sig : '');
        } else if (e.kind === 'list') {
          detail = (e.blocks || 0) + ' 块 / ' + (e.errs || 0) + ' 条';
        }
        return h('tr', { key: 'l' + i },
          h('td', { style: { ...S.td, ...S.mono, whiteSpace: 'nowrap' } }, fmtTime(e.t)),
          h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, KIND_LABEL[k] || k),
          h('td', { style: { ...S.td, ...S.mono, maxWidth: '340px', wordBreak: 'break-all' } }, detail || '—'),
          h('td', { style: { ...S.td, ...S.mono } }, e.ms != null ? e.ms + 'ms' : '—'),
        );
      });

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        head,
        h('div', { style: S.card },
          h('div', { style: { fontWeight: 600, marginBottom: '8px' } }, '记忆块 (' + (d.list || []).length + ')' ),
          blocks.length ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, blocks) : h('div', { style: S.hint }, '暂无块。'),
        ),
        h('div', { style: S.card },
          h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, '错误记忆日志'),
          h('div', { style: { ...S.hint, marginBottom: '8px' } },
            '模型调用 error_memory 的记录，以及插件自动落块 / 补轨迹。只保留最近 ' + 200 + ' 条。'),
          logRows.length
            ? h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
                h('thead', null, h('tr', null,
                  ['时间', '动作', '详情', '耗时'].map((t) => h('th', { key: t, style: S.th }, t)),
                )),
                h('tbody', null, logRows),
              )
            : h('div', { style: S.hint }, '还没有记录。'),
        ),
      );
    }

    function MemoryView(props) {
      const sessionId = props && props.sessionId;
      const [tab, setTab] = React.useState('session');
      const [data, setData] = React.useState(null);
      const [err, setErr] = React.useState('');
      const [busy, setBusy] = React.useState(false);

      const load = React.useCallback(() => {
        setBusy(true);
        fetch('/memzone/state?session=' + encodeURIComponent(sessionId || ''))
          .then((r) =>
            r.json().then((body) => {
              // Host 的 500 会带 { error }，读出来才有诊断价值
              if (!r.ok) throw new Error((body && body.error) || 'HTTP ' + r.status);
              return body;
            }).catch(() => {
              if (!r.ok) throw new Error('HTTP ' + r.status);
              return null;
            }),
          )
          .then((d) => { if (d) { setData(d); setErr(''); } })
          .catch((e) => setErr(String(e && e.message ? e.message : e)))
          .finally(() => setBusy(false));
      }, [sessionId]);

      React.useEffect(() => {
        load();
        const t = setInterval(load, 4000);
        return () => clearInterval(t);
      }, [load]);

      return h('div', { style: S.wrap },
        h('div', { style: S.bar },
          h('button', { style: S.tab(tab === 'session'), onClick: () => setTab('session') }, '本会话'),
          h('button', { style: S.tab(tab === 'zone'), onClick: () => setTab('zone') }, '本工作区'),
          h('button', { style: S.tab(tab === 'errors'), onClick: () => setTab('errors') },
            '错误记忆' + (data && data.errors && data.errors.errs ? ' (' + data.errors.errs + ')' : '')),
          h('div', { style: { flex: 1 } }),
          busy ? h('span', { style: S.hint }, '刷新中…') : null,
          h('button', { style: S.btn, onClick: load }, '刷新'),
        ),
        err ? h('div', { style: { ...S.bad, fontSize: '12px' } }, '读取失败：' + err) : null,
        !data
          ? h('div', { style: S.hint }, '加载中…')
          : tab === 'zone'
            ? h(ZonePanel, { data, selfId: sessionId })
            : tab === 'errors'
              ? h(ErrorPanel, { data })
              : h(SessionPanel, { data }),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'memzone',
          order: 35,
          label: '记忆',
        }, MemoryView));
      },
    };
  },
});
