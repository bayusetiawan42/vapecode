import { createServer, request as httpRequest, type Server } from 'node:http'
import net from 'node:net'
import { fetch as undiciFetch, ProxyAgent, type Dispatcher } from 'undici'

const DEFAULT_WARP_SOCKS = '127.0.0.1:40000'
const WARP_RECHECK_MS = 30_000

let gatewayServer: Server | undefined
let gatewayPort = 0
let gatewayDispatcher: Dispatcher | undefined
let warpAvailable: boolean | undefined
let warpCheckedAt = 0

function warpProxyAddress(): string {
  return (
    process.env.VAPECODE_OPENHOP_SOCKS ||
    process.env.OPENHOP_SOCKS_PROXY ||
    DEFAULT_WARP_SOCKS
  )
}

function isOpenHopDisabled(): boolean {
  return (
    process.env.VAPECODE_OPENHOP_DISABLE === '1' ||
    process.env.VAPECODE_OPENHOP_DISABLE === 'true'
  )
}

function parseHostPort(value: string, fallbackPort: number): { host: string; port: number } {
  const trimmed = value.trim()
  const ipv6 = trimmed.match(/^\[([^\]]+)\]:(\d+)$/)
  if (ipv6) return { host: ipv6[1], port: Number(ipv6[2]) || fallbackPort }
  const index = trimmed.lastIndexOf(':')
  if (index > 0 && trimmed.indexOf(':') === index) {
    const port = Number(trimmed.slice(index + 1))
    if (Number.isFinite(port) && port > 0) {
      return { host: trimmed.slice(0, index), port }
    }
  }
  return { host: trimmed, port: fallbackPort }
}

class SocketReader {
  private buffer = Buffer.alloc(0)
  private waiters: Array<{
    length: number
    resolve: (value: Buffer) => void
    reject: (error: Error) => void
  }> = []
  private error: Error | undefined
  private ended = false
  private readonly onData = (chunk: Buffer) => {
    this.buffer = Buffer.concat([this.buffer, chunk])
    this.flush()
  }
  private readonly onError = (error: Error) => {
    this.error = error
    this.rejectAll(error)
  }
  private readonly onClose = () => {
    this.ended = true
    this.rejectAll(new Error('SOCKS connection closed'))
  }

  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData)
    socket.on('error', this.onError)
    socket.on('close', this.onClose)
  }

  private flush(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0]
      if (this.buffer.length < waiter.length) return
      this.waiters.shift()
      const value = this.buffer.subarray(0, waiter.length)
      this.buffer = this.buffer.subarray(waiter.length)
      waiter.resolve(value)
    }
  }

  private rejectAll(error: Error): void {
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }

  read(length: number): Promise<Buffer> {
    if (this.error) return Promise.reject(this.error)
    if (this.ended) return Promise.reject(new Error('SOCKS connection closed'))
    if (this.buffer.length >= length) {
      const value = this.buffer.subarray(0, length)
      this.buffer = this.buffer.subarray(length)
      return Promise.resolve(value)
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ length, resolve, reject })
    })
  }

  detach(): void {
    this.socket.off('data', this.onData)
    this.socket.off('error', this.onError)
    this.socket.off('close', this.onClose)
    this.socket.pause()
    if (this.buffer.length > 0) {
      this.socket.unshift(this.buffer)
      this.buffer = Buffer.alloc(0)
    }
  }
}

async function connectDirect(host: string, port: number): Promise<net.Socket> {
  return await new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`Timed out connecting to ${host}:${port}`))
    }, 15_000)
    socket.once('connect', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

async function connectViaSocks5(
  proxy: string,
  host: string,
  port: number,
): Promise<net.Socket> {
  const address = parseHostPort(proxy, 1080)
  const socket = await connectDirect(address.host, address.port)
  try {
    const reader = new SocketReader(socket)
    socket.write(Buffer.from([0x05, 0x01, 0x00]))
    const method = await reader.read(2)
    if (method[0] !== 0x05 || method[1] !== 0x00) {
      throw new Error('SOCKS5 proxy rejected the no-auth method')
    }

    const hostBuffer = Buffer.from(host, 'utf8')
    const isIPv4 = net.isIP(host) === 4
    const atyp = isIPv4 ? 0x01 : 0x03
    const addressPart = isIPv4
      ? Buffer.from(host.split('.').map(part => Number(part)))
      : Buffer.concat([Buffer.from([hostBuffer.length]), hostBuffer])
    const request = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, atyp]),
      addressPart,
      Buffer.from([(port >> 8) & 0xff, port & 0xff]),
    ])
    socket.write(request)
    const reply = await reader.read(4)
    if (reply[0] !== 0x05 || reply[1] !== 0x00) {
      throw new Error(`SOCKS5 connect failed with code ${reply[1]}`)
    }
    const replyAtyp = reply[3]
    if (replyAtyp === 0x01) await reader.read(4 + 2)
    else if (replyAtyp === 0x04) await reader.read(16 + 2)
    else if (replyAtyp === 0x03) {
      const length = (await reader.read(1))[0]
      await reader.read(length + 2)
    } else {
      throw new Error(`SOCKS5 proxy returned unsupported address type ${replyAtyp}`)
    }
    reader.detach()
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

async function warpIsAvailable(): Promise<boolean> {
  const now = Date.now()
  if (warpAvailable !== undefined && now - warpCheckedAt < WARP_RECHECK_MS) {
    return warpAvailable
  }
  const address = parseHostPort(warpProxyAddress(), 40000)
  try {
    const socket = await connectDirect(address.host, address.port)
    socket.destroy()
    warpAvailable = true
  } catch {
    warpAvailable = false
  }
  warpCheckedAt = now
  return warpAvailable
}

async function connectEgress(host: string, port: number): Promise<net.Socket> {
  if (!isOpenHopDisabled() && (await warpIsAvailable())) {
    try {
      return await connectViaSocks5(warpProxyAddress(), host, port)
    } catch {
      // WARP can be installed but disconnected; direct egress keeps the CLI usable.
      warpAvailable = false
      warpCheckedAt = Date.now()
    }
  }
  return await connectDirect(host, port)
}

function parseConnectTarget(url: string): { host: string; port: number } {
  const ipv6 = url.match(/^\[([^\]]+)\]:(\d+)$/)
  if (ipv6) return { host: ipv6[1], port: Number(ipv6[2]) }
  const index = url.lastIndexOf(':')
  if (index <= 0) throw new Error(`Invalid CONNECT target: ${url}`)
  return { host: url.slice(0, index), port: Number(url.slice(index + 1)) }
}

async function startGateway(): Promise<number> {
  if (gatewayServer && gatewayPort) return gatewayPort
  const requestedPort = Number(process.env.VAPECODE_OPENHOP_PORT)
  const port = Number.isFinite(requestedPort) && requestedPort >= 0 ? requestedPort : 0
  const server = createServer((request, response) => {
    let target: URL
    try {
      target = new URL(request.url ?? '')
    } catch {
      response.writeHead(400).end('OpenHop gateway expects a proxy request.')
      return
    }
    const host = target.hostname
    const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
    void connectEgress(host, port)
      .then(socket => {
        const headers = { ...request.headers }
        delete headers['proxy-connection']
        delete headers['proxy-authorization']
        const upstream = httpRequest(
          {
            host,
            port,
            method: request.method,
            path: `${target.pathname}${target.search}`,
            headers,
            createConnection: () => {
              socket.resume()
              return socket
            },
          },
          upstreamResponse => {
            response.writeHead(
              upstreamResponse.statusCode ?? 502,
              upstreamResponse.headers,
            )
            upstreamResponse.pipe(response)
          },
        )
        upstream.on('error', error => {
          if (!response.headersSent) {
            response.writeHead(502, { 'content-type': 'text/plain' })
          }
          response.end(`OpenHop gateway error: ${error.message}`)
        })
        request.pipe(upstream)
      })
      .catch(error => {
        if (!response.headersSent) {
          response.writeHead(502, { 'content-type': 'text/plain' })
        }
        response.end(`OpenHop gateway error: ${error?.message ?? String(error)}`)
      })
  })
  server.on('connect', (request, clientSocket, head) => {
    let target: { host: string; port: number }
    try {
      target = parseConnectTarget(request.url ?? '')
    } catch {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return
    }
    void connectEgress(target.host, target.port)
      .then(upstream => {
        if (head?.length) upstream.write(head)
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
        upstream.resume()
        const destroy = () => {
          upstream.destroy()
          clientSocket.destroy()
        }
        upstream.on('error', destroy)
        clientSocket.on('error', destroy)
        upstream.on('close', destroy)
        clientSocket.on('close', destroy)
      })
      .catch(() => {
        if (!clientSocket.destroyed) {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        }
      })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('OpenHop gateway failed to bind a loopback port')
  }
  server.unref()
  gatewayServer = server
  gatewayPort = address.port
  return gatewayPort
}

export async function getOpenHopGatewayUrl(): Promise<string> {
  const port = await startGateway()
  return `http://127.0.0.1:${port}`
}

async function getOpenHopDispatcher(): Promise<Dispatcher> {
  if (gatewayDispatcher) return gatewayDispatcher
  const url = await getOpenHopGatewayUrl()
  gatewayDispatcher = new ProxyAgent(url)
  return gatewayDispatcher
}

export async function openHopFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  if (isOpenHopDisabled()) return fetch(input, init)
  const dispatcher = await getOpenHopDispatcher()
  return (await undiciFetch(input as any, {
    ...(init as any),
    dispatcher,
  })) as unknown as Response
}

export function getOpenHopStatus(): {
  enabled: boolean
  gatewayUrl?: string
  warpConfigured: boolean
  warpAvailable: boolean | undefined
} {
  return {
    enabled: !isOpenHopDisabled(),
    gatewayUrl: gatewayPort ? `http://127.0.0.1:${gatewayPort}` : undefined,
    warpConfigured: Boolean(warpProxyAddress()),
    warpAvailable,
  }
}
