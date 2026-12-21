// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { renderNginx } from '../scripts/render-nginx.mjs'

const template = readFileSync(new URL('../nginx.conf.template', import.meta.url), 'utf8')

describe('renderNginx', () => {
  const out = renderNginx(template, 'todo-x')

  it('앱 이름으로 모든 위치를 치환한다', () => {
    expect(out).toContain('location /app/todo-x/assets/')
    expect(out).toContain('/app/todo-x/index.html')
    expect(out).toContain('/app/todo-x-stage/index.html')
    expect(out).toContain('location /app/todo-x-stage/assets/')
    expect(out).not.toContain('__APP_NAME__')
  })

  it('healthz를 유지한다', () => {
    expect(out).toContain('location = /healthz')
  })
})
