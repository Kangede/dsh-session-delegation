/**
 * Client half of the session delegation bundle: the attribution line above a
 * task another session sent.
 *
 * Chat's `conversation.chat.user.before` chain seat renders above the official
 * user bubble. This entry elects only a `user` row whose durable source carries
 * a `sessionDelegation` marker, so owner-authored, malformed, and steering rows
 * keep the untouched official row. The line links back to the sending session by
 * id and shows its current title, so a rename never breaks the link.
 *
 * The browser artifact registers one lazy factory whose id equals the package
 * name; React comes from the browser module table.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-delegation',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Dictionary namespace owned by this bundle. */
    const NS = 'session-delegation'

    const EN = {
      'origin.from': 'Sent from another session: {title}',
      'origin.open': 'Open that session',
    }
    const ZH = {
      'origin.from': '由「{title}」从另一个会话发送',
      'origin.open': '打开该会话',
    }

    /**
     * Read the durable delegation marker from one user-message source.
     * Session data is persisted, so every field the line relies on is checked.
     * @param owner - Chat's seat owner props.
     * @returns the sending session, or null for every other row.
     */
    function selectDelegation(owner) {
      if (owner === null || typeof owner !== 'object') return null
      if (owner.kind !== 'user') return null
      const source = owner.source
      if (source === null || typeof source !== 'object') return null
      if (source.kind !== 'user') return null
      const marker = source.sessionDelegation
      if (marker === null || typeof marker !== 'object') return null
      const fromSessionId = marker.fromSessionId
      if (typeof fromSessionId !== 'string' || fromSessionId.trim() === '') return null
      const fromTitle = marker.fromTitle
      return {
        fromSessionId,
        ...(typeof fromTitle === 'string' && fromTitle.trim() !== '' ? { fromTitle } : {}),
      }
    }

    /** The reply glyph shown before the label. */
    function OriginIcon() {
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        style: { flex: 'none', display: 'block' },
      },
      h('path', {
        d: 'M6.2 3.8 2.6 7.4l3.6 3.6',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
      h('path', {
        d: 'M2.9 7.4h5.6a4 4 0 0 1 4 4v.8',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
      }))
    }

    /**
     * Register the attribution line in the Chat message-source seat.
     * @param ctx - Client root context carrying the slot and locale services.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, 'en', EN), 'session-delegation: en dictionary')
      ctx.effect(() => ctx.locale.register(NS, 'zh', ZH), 'session-delegation: zh dictionary')

      /** One attribution line above a delegated prompt. */
      function DelegationOrigin(props) {
        const [hovered, setHovered] = React.useState(false)
        const [focused, setFocused] = React.useState(false)
        const matched = props.matched ?? {}
        const fromSessionId = typeof matched.fromSessionId === 'string' ? matched.fromSessionId : ''
        const useSessions = props.useSessions
        // Live title of the sending session; a rename re-renders this line.
        const liveTitle = typeof useSessions === 'function'
          ? useSessions((state) => {
            const row = state?.byId?.[fromSessionId]
            return row === undefined ? undefined : row.displayTitle
          })
          : undefined
        const title = liveTitle ?? matched.fromTitle ?? fromSessionId
        const translate = typeof props.t === 'function' ? props.t : undefined
        const label = translate === undefined
          ? `Sent from another session: ${title}`
          : translate('origin.from', { title })
        const open = () => {
          try {
            ctx.uiWorkspace.openSession(fromSessionId)
          } catch {
            // A session the Host no longer lists simply does not navigate.
          }
        }
        return h('button', {
          type: 'button',
          'data-session-delegation': fromSessionId,
          title: `${fromSessionId}`,
          'aria-label': label,
          onClick: open,
          onMouseEnter: () => setHovered(true),
          onMouseLeave: () => setHovered(false),
          onFocus: () => setFocused(true),
          onBlur: () => setFocused(false),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            minWidth: 0,
            maxWidth: '100%',
            padding: '2px 6px',
            border: 'none',
            borderRadius: 'var(--dsw-radius-sm, 6px)',
            background: hovered ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
            color: hovered || focused ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-tertiary)',
            font: 'inherit',
            fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
            lineHeight: 'calc(18px + var(--dsh-content-font-delta-secondary, 0px))',
            cursor: 'pointer',
            outline: focused ? '1.5px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))' : 'none',
            outlineOffset: 1,
          },
        },
        h(OriginIcon, null),
        h('span', {
          style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        }, label))
      }

      ctx.slots.inject('conversation.chat.user.before', () => ctx.slots.register({
        name: 'conversation.chat.user.before',
        priority: 10,
        locale: NS,
        select: selectDelegation,
      }, DelegationOrigin))
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace'],
      apply,
    }
  },
})
