import { connect } from 'node:net'
const [route, params] = process.argv.slice(2)
const s = connect(process.env.BREAKPOINT_SOCKET)
let buf = ''
s.on('connect', () => s.write(JSON.stringify({ id: 'proof', route, params: params ? JSON.parse(params) : undefined }) + '\n'))
s.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { console.log(buf.slice(0, i)); s.destroy() } })
s.on('error', (e) => { console.error(e.message); process.exit(3) })
