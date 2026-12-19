import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

export function bootstrap(revision) {
  return createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (req.url === '/__revision') return res.end(revision)
    if (req.url === '/ready.js' || /^\/app\/[a-z0-9-]+\/ready\.js$/.test(req.url)) {
      res.setHeader('Content-Type', 'application/javascript')
      return res.end('document.title = "Awaiting publication"')
    }
    if (req.url !== '/' && !/^\/app\/[a-z0-9-]+\/$/.test(req.url)) return res.writeHead(404).end()
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end('<!doctype html><title>Pending</title><p>Awaiting publication</p><script src="./ready.js"></script>')
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  bootstrap(process.env.CONTAINER_APP_REVISION).listen(8080, '0.0.0.0')
