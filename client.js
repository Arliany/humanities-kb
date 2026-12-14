/**
 * DSH client half.
 *
 * Two registrations, same panel:
 *  - `settings.section` — a full management page under Settings;
 *  - `shell.overlay` — a docked right-side panel that stays available while reading.
 *
 * The panel itself is the local page served by the host plugin (started with the
 * plugin, so there is no URL to remember). Theme is passed through so the frame
 * follows the host's light/dark choice instead of the OS setting.
 *
 * Every component is wrapped in an error boundary: a throwing entry would blank the
 * slot, which is worse than showing a fallback with a retry.
 */
window.__ModuleLoader__.load({
  id: 'humanities-kb',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const PANEL_URL = 'http://127.0.0.1:7860/';

    /** Best-effort host theme detection; falls back to the OS preference. */
    function hostTheme(ctx) {
      try {
        const snapshot = ctx && ctx.theme && typeof ctx.theme.getTheme === 'function' ? ctx.theme.getTheme() : undefined;
        const mode = snapshot && (snapshot.mode || snapshot.appearance || snapshot.scheme);
        if (mode === 'dark' || mode === 'light') return mode;
        if (snapshot && typeof snapshot.dark === 'boolean') return snapshot.dark ? 'dark' : 'light';
      } catch (error) {
        // Fall through to the media query.
      }
      try {
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      } catch (error) {
        return 'light';
      }
    }

    function panelSrc(theme, compact) {
      return PANEL_URL + '?theme=' + encodeURIComponent(theme) + (compact ? '&embed=sidebar' : '&embed=page');
    }

    const borderColor = 'var(--dsw-alias-border-secondary, rgba(128,128,128,0.28))';
    const surface = 'var(--dsw-alias-bg-primary, #ffffff)';
    const textColor = 'var(--dsw-alias-fg-primary, inherit)';

    /** Shared status probe: returns 'checking' | 'ready' | 'failed'. */
    function usePanelHealth(enabled) {
      const [state, setState] = React.useState('checking');
      React.useEffect(() => {
        if (!enabled) return undefined;
        let alive = true;
        const probe = () => {
          fetch(PANEL_URL + 'api/health', { cache: 'no-store' })
            .then(response => response.json())
            .then(payload => { if (alive) setState(payload && payload.app === 'humanities-kb-panel' ? 'ready' : 'failed'); })
            .catch(() => { if (alive) setState('failed'); });
        };
        probe();
        const timer = setInterval(probe, 10000);
        return () => { alive = false; clearInterval(timer); };
      }, [enabled]);
      return state;
    }

    function Notice({ children, action }) {
      return h('div', { style: { padding: '10px 4px', fontSize: 12, color: textColor } }, children, action || null);
    }

    /** Settings page: full-height panel. */
    function SettingsPage(ctx) {
      return function SettingsPanel() {
        const [attempt, setAttempt] = React.useState(0);
        const health = usePanelHealth(true);
        const theme = hostTheme(ctx);
        return h('div', { style: { display: 'flex', flexDirection: 'column', height: 'calc(100vh - 140px)', minHeight: 480, color: textColor } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '4px 2px 10px' } },
            h('strong', { style: { fontSize: 15 } }, '人文社科知识库'),
            h('span', { style: { opacity: 0.65, fontSize: 12 } }, '上传书籍 · 自动学习 · 校对纠错'),
            h('a', { href: PANEL_URL, target: '_blank', rel: 'noreferrer', style: { marginLeft: 'auto', fontSize: 12 } }, '在新窗口打开'),
          ),
          health === 'failed'
            ? h(Notice, null,
              '本地面板没有响应。它随 humanities-kb 插件启动；若刚重载过插件，等两三秒再重试。若端口 7860 被占用，请先关闭占用它的程序。',
              h('button', { onClick: () => setAttempt(attempt + 1), style: { marginLeft: 8, cursor: 'pointer' } }, '重试'))
            : h('iframe', {
              key: attempt,
              src: panelSrc(theme, false),
              title: '人文社科知识库面板',
              style: { flex: 1, width: '100%', border: '1px solid ' + borderColor, borderRadius: 10, background: surface },
            }),
        );
      };
    }

    /** Docked right-side panel: a slim tab when closed, a column when open. */
    function SidePanel(ctx) {
      return function SideDock() {
        const [open, setOpen] = React.useState(() => {
          try { return window.localStorage.getItem('hkb.side.open') === '1'; } catch (error) { return false; }
        });
        React.useEffect(() => {
          try { window.localStorage.setItem('hkb.side.open', open ? '1' : '0'); } catch (error) { /* ignore */ }
        }, [open]);
        const health = usePanelHealth(open);
        const theme = hostTheme(ctx);
        const [attempt, setAttempt] = React.useState(0);

        if (!open) {
          return h('button', {
            type: 'button',
            title: '打开人文社科知识库',
            onClick: () => setOpen(true),
            style: {
              position: 'fixed', right: 0, top: '42%', zIndex: 30,
              padding: '12px 8px', writingMode: 'vertical-rl', letterSpacing: 2,
              background: surface, color: textColor, border: '1px solid ' + borderColor,
              borderRight: 'none', borderRadius: '8px 0 0 8px', cursor: 'pointer', fontSize: 12,
            },
          }, '知识库');
        }

        return h('div', {
          style: {
            position: 'fixed', right: 12, top: 56, bottom: 12, width: 430, zIndex: 30,
            display: 'flex', flexDirection: 'column',
            background: surface, color: textColor,
            border: '1px solid ' + borderColor, borderRadius: 12,
            boxShadow: '0 10px 40px rgba(0,0,0,0.22)', overflow: 'hidden',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderBottom: '1px solid ' + borderColor } },
            h('strong', { style: { fontSize: 13 } }, '人文社科知识库'),
            h('span', { style: { fontSize: 11, opacity: 0.65 } }, health === 'ready' ? '已连接' : health === 'checking' ? '连接中…' : '未连接'),
            h('a', { href: PANEL_URL, target: '_blank', rel: 'noreferrer', style: { marginLeft: 'auto', fontSize: 11 } }, '新窗口'),
            h('button', { type: 'button', onClick: () => setOpen(false), title: '收起', style: { cursor: 'pointer', padding: '2px 8px' } }, '×'),
          ),
          health === 'failed'
            ? h(Notice, null,
              '面板未响应。它随插件启动；稍等再试，或确认 7860 端口未被占用。',
              h('button', { onClick: () => setAttempt(attempt + 1), style: { marginLeft: 8, cursor: 'pointer' } }, '重试'))
            : h('iframe', {
              key: attempt,
              src: panelSrc(theme, true),
              title: '人文社科知识库侧栏面板',
              style: { flex: 1, width: '100%', border: 0, background: surface },
            }),
        );
      };
    }

    /** Keeps a broken entry from blanking the slot. */
    class Boundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }
      static getDerivedStateFromError(error) {
        return { error: error };
      }
      render() {
        if (this.state.error) {
          return h('div', { style: { padding: 10, fontSize: 12, color: '#b42318' } },
            '人文社科知识库面板渲染失败：' + String(this.state.error && this.state.error.message ? this.state.error.message : this.state.error));
        }
        return this.props.children;
      }
    }

    function guard(component) {
      return function Guarded(props) {
        return h(Boundary, null, h(component, props));
      };
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function') return;
        const Settings = guard(SettingsPage(ctx || {}));
        const Side = guard(SidePanel(ctx || {}));
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'humanities-kb', order: 60, label: '人文社科知识库',
        }, Settings));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'humanities-kb-side', order: 40, label: '人文社科知识库侧栏',
        }, Side));
      },
    };
  },
});
