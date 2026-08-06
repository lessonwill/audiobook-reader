/* 播放控件用内联 SVG，避免 ⏮⏭ 这类字符在各系统被渲染成彩色 emoji */

type P = { size?: number }

const svg = (path: React.ReactNode, size: number) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
    {path}
  </svg>
)

export const IconPrevChapter = ({ size = 17 }: P) =>
  svg(
    <>
      <rect x="3" y="5" width="2" height="14" rx="1" />
      <path d="M13 5.7v12.6c0 .8-.9 1.3-1.6.8l-4.4-3.2a1 1 0 0 1 0-1.6l4.4-3.2c.7-.5 1.6 0 1.6.8z" />
      <path d="M21 5.7v12.6c0 .8-.9 1.3-1.6.8l-4.4-3.2a1 1 0 0 1 0-1.6l4.4-3.2c.7-.5 1.6 0 1.6.8z" />
    </>,
    size,
  )

export const IconPrev = ({ size = 17 }: P) =>
  svg(
    <>
      <rect x="5" y="5" width="2.2" height="14" rx="1.1" />
      <path d="M19 5.7v12.6c0 .8-.9 1.3-1.6.8l-8.4-6.3a1 1 0 0 1 0-1.6l8.4-6.3c.7-.5 1.6 0 1.6.8z" />
    </>,
    size,
  )

export const IconNext = ({ size = 17 }: P) =>
  svg(
    <>
      <path d="M5 5.7v12.6c0 .8.9 1.3 1.6.8l8.4-6.3a1 1 0 0 0 0-1.6L6.6 4.9c-.7-.5-1.6 0-1.6.8z" />
      <rect x="16.8" y="5" width="2.2" height="14" rx="1.1" />
    </>,
    size,
  )

export const IconNextChapter = ({ size = 17 }: P) =>
  svg(
    <>
      <path d="M3 5.7v12.6c0 .8.9 1.3 1.6.8L9 15.9a1 1 0 0 0 0-1.6L4.6 4.9c-.7-.5-1.6 0-1.6.8z" />
      <path d="M11 5.7v12.6c0 .8.9 1.3 1.6.8l4.4-3.2a1 1 0 0 0 0-1.6l-4.4-3.2c-.7-.5-1.6 0-1.6.8z" />
      <rect x="19" y="5" width="2" height="14" rx="1" />
    </>,
    size,
  )

export const IconPlay = ({ size = 18 }: P) =>
  svg(<path d="M7 4.8v14.4c0 .9 1 1.4 1.7.9l11-7.2a1 1 0 0 0 0-1.8l-11-7.2c-.7-.5-1.7 0-1.7.9z" />, size)

export const IconPause = ({ size = 18 }: P) =>
  svg(
    <>
      <rect x="6" y="4.5" width="4" height="15" rx="1.3" />
      <rect x="14" y="4.5" width="4" height="15" rx="1.3" />
    </>,
    size,
  )

export const IconMenu = ({ size = 18 }: P) =>
  svg(
    <>
      <rect x="3" y="5.5" width="18" height="2" rx="1" />
      <rect x="3" y="11" width="18" height="2" rx="1" />
      <rect x="3" y="16.5" width="18" height="2" rx="1" />
    </>,
    size,
  )

export const IconStar = ({ size = 15 }: P) =>
  svg(
    <path
      d="M12 3.6l2.5 5.1 5.6.8-4 3.9 1 5.6-5-2.6-5 2.6 1-5.6-4-3.9 5.6-.8L12 3.6z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
    />,
    size,
  )

export const IconGear = ({ size = 15 }: P) =>
  svg(
    <>
      <path
        d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
      />
      <path
        d="M19.4 13.5a1.4 1.4 0 0 0 .3 1.5l.1.1a1.7 1.7 0 1 1-2.4 2.4l-.1-.1a1.4 1.4 0 0 0-1.5-.3 1.4 1.4 0 0 0-.9 1.3v.2a1.7 1.7 0 1 1-3.4 0v-.1a1.4 1.4 0 0 0-.9-1.3 1.4 1.4 0 0 0-1.5.3l-.1.1a1.7 1.7 0 1 1-2.4-2.4l.1-.1a1.4 1.4 0 0 0 .3-1.5 1.4 1.4 0 0 0-1.3-.9h-.2a1.7 1.7 0 1 1 0-3.4h.1a1.4 1.4 0 0 0 1.3-.9 1.4 1.4 0 0 0-.3-1.5l-.1-.1a1.7 1.7 0 1 1 2.4-2.4l.1.1a1.4 1.4 0 0 0 1.5.3h.1a1.4 1.4 0 0 0 .9-1.3v-.2a1.7 1.7 0 1 1 3.4 0v.1a1.4 1.4 0 0 0 .9 1.3 1.4 1.4 0 0 0 1.5-.3l.1-.1a1.7 1.7 0 1 1 2.4 2.4l-.1.1a1.4 1.4 0 0 0-.3 1.5v.1a1.4 1.4 0 0 0 1.3.9h.2a1.7 1.7 0 1 1 0 3.4h-.1a1.4 1.4 0 0 0-1.3.9z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </>,
    size,
  )
