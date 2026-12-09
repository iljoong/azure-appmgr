import { useState } from 'react'
import AccountProfile from './AccountProfile'

export default function App() {
  const [count, setCount] = useState(0)

  return (
    <main className="starter">
      <AccountProfile />
      <div className="logos">
        <a href="https://vite.dev" target="_blank" rel="noreferrer" aria-label="Vite 공식 문서">
          <svg className="logo vite" viewBox="0 0 100 100" aria-hidden="true">
            <defs>
              <linearGradient id="vite-gradient" x1="0" y1="0" x2="1" y2="1">
                <stop stopColor="#41d1ff" />
                <stop offset="1" stopColor="#bd34fe" />
              </linearGradient>
            </defs>
            <path fill="url(#vite-gradient)" d="M5 15 50 95 95 15 50 24Z" />
            <path fill="#ffce39" d="m55 2-23 48h18l-7 31 30-47H55L65 2Z" />
          </svg>
        </a>
        <a href="https://react.dev" target="_blank" rel="noreferrer" aria-label="React 공식 문서">
          <svg className="logo react" viewBox="0 0 100 100" aria-hidden="true">
            <g fill="none" stroke="#61dafb" strokeWidth="4">
              <ellipse cx="50" cy="50" rx="45" ry="17" />
              <ellipse cx="50" cy="50" rx="45" ry="17" transform="rotate(60 50 50)" />
              <ellipse cx="50" cy="50" rx="45" ry="17" transform="rotate(120 50 50)" />
            </g>
            <circle cx="50" cy="50" r="8" fill="#61dafb" />
          </svg>
        </a>
      </div>
      <h1>Vite + React</h1>
      <div className="card">
        <button type="button" onClick={() => setCount(value => value + 1)}>
          카운터: {count}
        </button>
        <p><code>src/App.tsx</code>를 수정하고 저장해 보세요.</p>
      </div>
      <p className="read-the-docs">Vite와 React 로고를 눌러 공식 문서를 확인하세요.</p>
    </main>
  )
}
