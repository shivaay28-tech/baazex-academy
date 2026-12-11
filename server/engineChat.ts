import { readChartBuffer } from './chartLabel.js'
import { guardedEngineChat } from './engineChatGuarded.js'
import { fetchTradingViewQuotes } from './tradingViewQuotes.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin } from 'vite'

function readBody(req: IncomingMessage) {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function adapt(req: IncomingMessage, res: ServerResponse) {
  const raw = await readBody(req)
  const abort = new AbortController()
  req.on('aborted', () => abort.abort())
  const request = new Request('http://local/api/engine/chat', {
    method: req.method ?? 'POST',
    headers: {
      'content-type': req.headers['content-type'] ?? 'application/json',
      authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : '',
      'x-forwarded-for': req.socket.remoteAddress ?? '',
    },
    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : raw || undefined,
    signal: abort.signal,
  })
  const response = await guardedEngineChat(request)
  res.statusCode = response.status
  response.headers.forEach((value, key) => {
    res.setHeader(key, value)
  })
  if (!response.body) {
    res.end()
    return
  }
  const reader = response.body.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    res.write(value)
  }
  res.end()
}

function requestedSymbols(req: IncomingMessage) {
  const raw = req.url ?? ''
  const query = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : ''
  const symbols = new URLSearchParams(query).get('symbols')
  if (!symbols) return undefined
  const names = symbols.split(',').map((item) => item.trim()).filter(Boolean)
  return names.length ? names : undefined
}

function sendChartLabel(req: IncomingMessage, res: ServerResponse) {
  void readBody(req)
    .then(async (raw) => {
      const body = JSON.parse(raw || '{}') as { image?: string }
      const image = body.image ?? ''
      const base64 = image.includes(',') ? image.slice(image.indexOf(',') + 1) : image
      const label = base64 ? await readChartBuffer(Buffer.from(base64, 'base64')) : { symbol: undefined, timeframe: undefined, printedPrice: undefined }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.setHeader('cache-control', 'no-store')
      res.end(
        JSON.stringify({
          symbol: label.symbol ?? null,
          timeframe: label.timeframe ?? null,
          printedPrice: label.printedPrice ?? null,
        }),
      )
    })
    .catch(() => {
      res.statusCode = 500
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ symbol: null, timeframe: null, printedPrice: null }))
    })
}

function sendQuotes(req: IncomingMessage, res: ServerResponse) {
  void fetchTradingViewQuotes(requestedSymbols(req))
    .then((quotes) => {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify({ quotes }))
    })
    .catch(() => {
      res.statusCode = 502
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ quotes: [] }))
    })
}

export function engineChatPlugin(): Plugin {
  return {
    name: 'baazex-engine-chat',
    configureServer(server) {
      server.middlewares.use('/api/engine/quotes', sendQuotes)
      server.middlewares.use('/api/engine/chart-label', sendChartLabel)
      server.middlewares.use('/api/engine/chat', (req, res) => {
        void adapt(req, res)
      })
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/engine/quotes', sendQuotes)
      server.middlewares.use('/api/engine/chart-label', sendChartLabel)
      server.middlewares.use('/api/engine/chat', (req, res) => {
        void adapt(req, res)
      })
    },
  }
}
